import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore, type Store } from "../src/core/store.ts";
import { type Ack, applyTx, MAX_OPS, type Nack, type Op } from "../src/core/tx.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8")) as {
  elements: CanonicalElement[];
};
const proto = fixture.elements.find((e) => e.type === "rectangle") as CanonicalElement;
const rect = (id: string, extra: Partial<CanonicalElement> = {}): CanonicalElement => ({
  ...structuredClone(proto),
  id,
  boundElements: null,
  version: 1,
  versionNonce: 11,
  isDeleted: false,
  ...extra,
});

let clock = 1_000;
const opts = { now: () => clock++, create: true };
const fresh = () => new SqliteStore(openDatabase(":memory:"));
const ok = (o: ReturnType<typeof applyTx>): Ack => {
  if (!o.ok) throw new Error(`nack ${o.code}: ${o.message}`);
  return o;
};
const no = (o: ReturnType<typeof applyTx>): Nack => {
  if (o.ok) throw new Error("expected a nack");
  return o;
};
const txCount = (s: SqliteStore, board: string) =>
  (s.db.query("SELECT count(*) AS n FROM tx WHERE board = ?").get(board) as { n: number }).n;
let seq = 0;
const tx = (ops: Op[], extra: Record<string, unknown> = {}) => ({ id: `t${++seq}`, client: "c1", ops, ...extra });

test("a committed transaction gets rev+1, writes its elements and records a tx row", () => {
  const s = fresh();
  const a = ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("r1") },
        { op: "create", element: rect("r2") },
      ]),
      opts,
    ),
  );
  expect(a.rev).toBe(1);
  expect(a.results).toEqual([
    { status: "ok", id: "r1" },
    { status: "ok", id: "r2" },
  ]);
  expect(a.elements.map((e) => e.id)).toEqual(["r1", "r2"]);
  expect(s.board("b")?.rev).toBe(1);
  expect(s.element("b", "r1")?.changedRev).toBe(1);
  const row = s.findTx("b", "c1", a.tx);
  expect(row?.rev).toBe(1);
  expect(row?.epoch).toBe(a.epoch);
  expect(row?.summary).toEqual({ ops: { create: 2 }, changed: 2 });
});

test("revisions strictly increase per board and are independent across boards", () => {
  const s = fresh();
  const revs: number[] = [];
  for (let i = 0; i < 5; i++) revs.push(ok(applyTx(s, "b", tx([{ op: "create", element: rect(`r${i}`) }]), opts)).rev);
  expect(revs).toEqual([1, 2, 3, 4, 5]);
  expect(ok(applyTx(s, "other", tx([{ op: "create", element: rect("x") }]), opts)).rev).toBe(1);
  expect(ok(applyTx(s, "b", tx([{ op: "delete", ids: ["r0"] }]), opts)).rev).toBe(6);
  expect(txCount(s, "b")).toBe(6);
  // A no-op still gets an idempotent receipt.
  expect(ok(applyTx(s, "b", tx([{ op: "delete", ids: ["r0"] }]), opts)).results).toEqual([
    { status: "noop", id: "r0" },
  ]);
  expect(s.board("b")?.rev).toBe(6);
  const missing = tx([{ op: "delete", ids: ["future"] }]);
  expect(ok(applyTx(s, "b", missing, opts)).rev).toBe(6);
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("future") }]), opts));
  expect(ok(applyTx(s, "b", missing, opts))).toMatchObject({ duplicate: true, rev: 6 });
  expect(s.element("b", "future")?.element.isDeleted).toBe(false);
});

test("a failing op rolls back the whole transaction", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("keep") }]), opts));
  const before = s.element("b", "keep");
  // Valid shape, but the third op produces an invalid element (width must be a finite number).
  const bad = no(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("new1") },
        { op: "set", id: "keep", fields: { x: 500 } },
        { op: "set", id: "new1", fields: { width: "wide" } },
      ]),
      opts,
    ),
  );
  expect(bad.code).toBe("invalid");
  expect(bad.message).toMatch(/ops\[2\] set: width/);
  expect(s.element("b", "new1")).toBeNull();
  expect(s.element("b", "keep")).toEqual(before);
  expect(s.board("b")?.rev).toBe(1);
  expect(txCount(s, "b")).toBe(1);
});

test("a store failure mid-transaction rolls back everything already written", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("a") }]), opts));
  let puts = 0;
  const failing: Store = Object.assign(Object.create(s), {
    putElement(board: string, e: CanonicalElement, meta: { rev: number; by: string; now: number }) {
      if (++puts === 2) throw new Error("disk full");
      s.putElement(board, e, meta);
    },
  });
  expect(() =>
    applyTx(
      failing,
      "b",
      tx([
        { op: "create", element: rect("c") },
        { op: "delete", ids: ["a"] },
      ]),
      opts,
    ),
  ).toThrow("disk full");
  expect(s.element("b", "c")).toBeNull();
  expect(s.element("b", "a")?.element.isDeleted).toBe(false);
  expect(s.board("b")?.rev).toBe(1);
  expect(txCount(s, "b")).toBe(1);
});

test("malformed transactions are refused before touching the store", () => {
  const s = fresh();
  const cases: [unknown, RegExp][] = [
    [{ id: "", ops: [{ op: "delete", ids: ["a"] }] }, /tx id/],
    [{ id: "x", ops: [] }, /ops/],
    [{ id: "x", ops: [{ op: "explode" }] }, /unknown op/],
    [{ id: "x", ops: [{ op: "create", element: { ...rect("a"), label: { text: "hi" } } }] }, /shorthand/],
    [{ id: "x", ops: [{ op: "set", id: "a", fields: { version: 9 } }] }, /cannot set version/],
    [{ id: "x", ops: [{ op: "set", id: "a", fields: { isDeleted: true } }] }, /cannot set isDeleted/],
    [{ id: "x", ops: [{ op: "delete", ids: [] }] }, /ids/],
    [{ id: "x", ifRev: -1, ops: [{ op: "delete", ids: ["a"] }] }, /ifRev/],
  ];
  for (const [body, message] of cases) {
    const n = no(applyTx(s, "b", body as never, opts));
    expect(n.code).toBe("invalid");
    expect(n.message).toMatch(message);
  }
  expect(no(applyTx(s, "../etc", tx([{ op: "delete", ids: ["a"] }]), opts)).code).toBe("invalid");
  const many = Array.from({ length: MAX_OPS + 1 }, (_, i) => ({ op: "delete", ids: [`e${i}`] }) as Op);
  expect(no(applyTx(s, "b", tx(many), opts)).code).toBe("too_large");
  expect(s.board("b")).toBeNull();
});

test("unknown boards are not_found unless creation is allowed", () => {
  const s = fresh();
  expect(no(applyTx(s, "nope", tx([{ op: "delete", ids: ["a"] }]), { now: opts.now })).code).toBe("not_found");
  expect(s.board("nope")).toBeNull();
  const a = ok(applyTx(s, "nope", tx([{ op: "delete", ids: ["a"] }]), opts));
  expect(a.results).toEqual([{ status: "missing", id: "a" }]);
  expect(s.board("nope")?.epoch).toBe(a.epoch);
});

test("ifRev guards against a board that moved on", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("a") }]), opts));
  const n = no(applyTx(s, "b", tx([{ op: "delete", ids: ["a"] }], { ifRev: 0 }), opts));
  expect(n).toMatchObject({ code: "precondition_failed", rev: 1, retryable: false });
  expect(s.element("b", "a")?.element.isDeleted).toBe(false);
  expect(ok(applyTx(s, "b", tx([{ op: "delete", ids: ["a"] }], { ifRev: 1 }), opts)).rev).toBe(2);
});

test("a resent transaction returns the stored ack and is not applied twice", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("a") }]), opts));
  const body = tx([{ op: "set", id: "a", fields: { x: 42 } }]);
  const first = ok(applyTx(s, "b", body, opts));
  const again = ok(applyTx(s, "b", body, opts));
  expect(again).toMatchObject({ duplicate: true, rev: first.rev, results: first.results, epoch: first.epoch });
  expect(s.board("b")?.rev).toBe(2);
  expect(s.element("b", "a")?.element.version).toBe(first.elements[0]?.version as number);
  // Same tx id from another client is a different transaction.
  expect(ok(applyTx(s, "b", { ...body, client: "c2" }, opts)).rev).toBe(3);
});

test("per-op outcomes: exists, gone, missing, noop", () => {
  const s = fresh();
  ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("a") },
        { op: "create", element: rect("d") },
      ]),
      opts,
    ),
  );
  ok(applyTx(s, "b", tx([{ op: "delete", ids: ["d"] }]), opts));
  const a = ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("a", { x: 999 }) },
        { op: "set", id: "d", fields: { x: 1 } },
        { op: "set", id: "zz", fields: { x: 1 } },
        { op: "restore", ids: ["a"] },
      ]),
      opts,
    ),
  );
  expect(a.results.map((r) => r.status)).toEqual(["exists", "gone", "missing", "noop"]);
  expect(a.elements).toEqual([]);
  expect(s.element("b", "a")?.element.x).toBe(proto.x);
});

test("set merges only the named fields and moves the clock forward", () => {
  const s = fresh();
  const created = ok(applyTx(s, "b", tx([{ op: "create", element: rect("a", { x: 1, y: 2 }) }]), opts));
  const e0 = created.elements[0] as CanonicalElement;
  // Agent style: no base, so the server assigns a clock above the stored one.
  const r1 = ok(applyTx(s, "b", tx([{ op: "set", id: "a", fields: { x: 10 } }]), opts));
  const e1 = r1.elements[0] as CanonicalElement;
  expect(r1.results[0]?.status).toBe("rebased");
  expect(e1).toMatchObject({ x: 10, y: 2, version: e0.version + 1 });
  expect(e1.versionNonce).not.toBe(e0.versionNonce);
  // Editor style fast path: base equals the stored clock and the client assigned a newer one.
  const mine = { version: e1.version + 1, nonce: 777 };
  const r2 = ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "set", id: "a", fields: { y: 20 }, base: { version: e1.version, nonce: e1.versionNonce }, clock: mine },
      ]),
      opts,
    ),
  );
  expect(r2.results[0]?.status).toBe("ok");
  expect(r2.elements[0]).toMatchObject({ x: 10, y: 20, version: mine.version, versionNonce: 777 });
  // Stale base: rebased, clock lands above both the stored and the client's clock.
  const r3 = ok(
    applyTx(
      s,
      "b",
      tx([{ op: "set", id: "a", fields: { x: 5 }, base: { version: 1, nonce: 11 }, clock: { version: 2, nonce: 5 } }]),
      opts,
    ),
  );
  expect(r3.results[0]?.status).toBe("rebased");
  expect(r3.elements[0]).toMatchObject({ x: 5, y: 20, version: mine.version + 1 });
});

test("ops in one transaction see each other's effects", () => {
  const s = fresh();
  const a = ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("a") },
        { op: "set", id: "a", fields: { x: 7 } },
        { op: "delete", ids: ["a"] },
        { op: "restore", ids: ["a"] },
      ]),
      opts,
    ),
  );
  expect(a.results.map((r) => r.status)).toEqual(["ok", "rebased", "ok", "ok"]);
  expect(a.elements).toHaveLength(1);
  expect(a.elements[0]).toMatchObject({ x: 7, isDeleted: false, version: 4 });
  expect(s.element("b", "a")?.element).toEqual(a.elements[0] as CanonicalElement);
});

test("delete leaves a tombstone with the latest content and a bumped clock; restore brings it back", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("a", { x: 3 }) }]), opts));
  const d = ok(applyTx(s, "b", tx([{ op: "delete", ids: ["a"] }]), opts));
  expect(d.elements[0]).toMatchObject({ isDeleted: true, x: 3, version: 2 });
  const stored = s.element("b", "a");
  expect(stored?.deletedAt).not.toBeNull();
  expect(s.elements("b").map((x) => x.element.id)).toEqual([]);
  expect(s.elements("b", { includeDeleted: true }).map((x) => x.element.id)).toEqual(["a"]);
  const r = ok(applyTx(s, "b", tx([{ op: "restore", ids: ["a"] }]), opts));
  expect(r.elements[0]).toMatchObject({ isDeleted: false, x: 3, version: 3 });
  expect(s.element("b", "a")?.deletedAt).toBeNull();
  // Re-creating over a tombstone keeps the clock moving forward even if the client sent an old version.
  ok(applyTx(s, "b", tx([{ op: "delete", ids: ["a"] }]), opts));
  const c = ok(applyTx(s, "b", tx([{ op: "create", element: rect("a", { version: 1 }) }]), opts));
  expect(c.results[0]?.status).toBe("rebased");
  expect((c.elements[0] as CanonicalElement).version).toBe(5);
});

test("elements since a revision includes tombstones for resume", () => {
  const s = fresh();
  ok(
    applyTx(
      s,
      "b",
      tx([
        { op: "create", element: rect("a") },
        { op: "create", element: rect("b") },
      ]),
      opts,
    ),
  );
  ok(applyTx(s, "b", tx([{ op: "delete", ids: ["a"] }]), opts));
  ok(applyTx(s, "b", tx([{ op: "set", id: "b", fields: { x: 1 } }]), opts));
  const since = s.elements("b", { since: 1, includeDeleted: true }).map((x) => [x.element.id, x.changedRev]);
  expect(since).toEqual([
    ["a", 2],
    ["b", 3],
  ]);
});

test("set with unset removes fields; removals are validated like sets", () => {
  const s = fresh();
  ok(applyTx(s, "b", tx([{ op: "create", element: rect("u", { link: "https://x", customData: { a: 1 } }) }]), opts));
  const a = ok(applyTx(s, "b", tx([{ op: "set", id: "u", fields: { x: 5 }, unset: ["customData"] }]), opts));
  expect(a.elements[0]?.x).toBe(5);
  expect(a.elements[0]).not.toHaveProperty("customData");
  expect(s.element("b", "u")?.element).not.toHaveProperty("customData");
  expect(s.element("b", "u")?.fieldClocks.customData?.[2]).toBe("c1"); // the removal is a write like any other
  // Protected fields, a field both set and unset, undefined values, and a removal that breaks the element are refused.
  expect(no(applyTx(s, "b", tx([{ op: "set", id: "u", fields: {}, unset: ["version"] }]), opts)).code).toBe("invalid");
  expect(no(applyTx(s, "b", tx([{ op: "set", id: "u", fields: { x: 1 }, unset: ["x"] }]), opts)).code).toBe("invalid");
  expect(no(applyTx(s, "b", tx([{ op: "set", id: "u", fields: { x: undefined } }]), opts)).code).toBe("invalid");
  expect(no(applyTx(s, "b", tx([{ op: "set", id: "u", fields: {}, unset: ["width"] }]), opts)).code).toBe("invalid");
  expect(s.element("b", "u")?.element.width).toBe(a.elements[0]?.width);
});
