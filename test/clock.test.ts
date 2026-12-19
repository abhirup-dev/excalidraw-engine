import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { advances, createClock, editorClock, engineClock, reconcile, revive, tombstone } from "../src/core/clock.ts";
import { collectGarbage, resumable, TX_RETENTION_MS } from "../src/core/gc.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Ack, applyTx, type Op, type TxOptions } from "../src/core/tx.ts";
import { type CanonicalElement, clockOf, GC_HORIZON_MS } from "../src/protocol/index.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8")) as {
  elements: CanonicalElement[];
};
const proto = fixture.elements.find((e) => e.type === "rectangle") as CanonicalElement;
const rect = (id: string, extra: Partial<CanonicalElement> = {}): CanonicalElement => ({
  ...structuredClone(proto),
  id,
  boundElements: null,
  version: 3,
  versionNonce: 50,
  isDeleted: false,
  ...extra,
});
const DAY = 24 * 3600 * 1000;
let seq = 0;
const run = (s: SqliteStore, ops: Op[], options: TxOptions & { at?: number } = {}): Ack => {
  const at = options.at ?? 1_000;
  const o = applyTx(s, "b", { id: `t${++seq}`, client: "c", ops }, { create: true, now: () => at, ...options });
  if (!o.ok) throw new Error(o.message);
  return o;
};
const fresh = () => new SqliteStore(openDatabase(":memory:"));
const el = (s: SqliteStore, id: string) => s.element("b", id)?.element as CanonicalElement;

test("editor clocks: kept on the fast path, rebased above both otherwise", () => {
  const stored = { version: 5, nonce: 100 };
  expect(editorClock(stored, stored, { version: 6, nonce: 7 })).toEqual({ clock: { version: 6, nonce: 7 }, status: "ok" });
  // The version must strictly increase; an equal version with a lower nonce is not a legal successor.
  const tie = editorClock(stored, stored, { version: 5, nonce: 1 }, () => 0.5);
  expect(tie.status).toBe("rebased");
  expect(tie.clock.version).toBe(6);
  // Stale base: above the stored clock and the editor's.
  const stale = editorClock(stored, { version: 4, nonce: 9 }, { version: 9, nonce: 9 });
  expect(stale.status).toBe("rebased");
  expect(stale.clock.version).toBe(10);
  // No base (agents): always rebased.
  expect(editorClock(stored, undefined, undefined).clock.version).toBe(6);
  expect(advances({ version: 6, nonce: 1 }, stored)).toBe(true);
  expect(advances({ version: 5, nonce: 1 }, stored)).toBe(false);
});

test("engine clocks always advance and always change the nonce", () => {
  const stored = { version: 5, nonce: 100 };
  for (let i = 0; i < 200; i++) {
    const next = engineClock(stored);
    expect(next.version).toBe(6);
    expect(next.nonce).not.toBe(100);
  }
  // Even a random source that would repeat the nonce gets a different one.
  const repeat = engineClock({ version: 1, nonce: 1 }, undefined, () => 0);
  expect(repeat.nonce).not.toBe(1);
});

test("create keeps a new element's clock and advances past a tombstone", () => {
  expect(createClock({ version: 1, nonce: 9 }, undefined)).toEqual({ clock: { version: 1, nonce: 9 }, status: "ok" });
  expect(createClock({ version: 8, nonce: 9 }, { version: 4, nonce: 1 }).status).toBe("ok");
  const over = createClock({ version: 2, nonce: 9 }, { version: 4, nonce: 1 });
  expect(over).toMatchObject({ status: "rebased", clock: { version: 5 } });
  const s = fresh();
  const created = run(s, [{ op: "create", element: rect("a") }]);
  expect(clockOf(created.elements[0] as CanonicalElement)).toEqual({ version: 3, nonce: 50 });
});

test("delete is a tombstone with a bumped clock and the latest content; deleting it again is a no-op", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a", { x: 42 }) }]);
  const d = run(s, [{ op: "delete", ids: ["a"] }], { at: 2_000 });
  const t = el(s, "a");
  expect(t).toMatchObject({ isDeleted: true, x: 42, version: 4, updated: 2_000 });
  expect(t.versionNonce).not.toBe(50);
  expect(d.elements).toEqual([t]);
  expect(s.element("b", "a")?.deletedAt).toBe(2_000);
  const again = run(s, [{ op: "delete", ids: ["a"] }], { at: 3_000 });
  expect(again.results).toEqual([{ status: "noop", id: "a" }]);
  expect(el(s, "a")).toEqual(t);
  expect(s.element("b", "a")?.deletedAt).toBe(2_000);
  // Editing a tombstone is refused; it stays as it was.
  expect(run(s, [{ op: "set", id: "a", fields: { x: 1 } }]).results[0]?.status).toBe("gone");
  expect(el(s, "a")).toEqual(t);
});

test("restore brings a tombstone back with a bumped clock; restoring a live element is a no-op", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a", { x: 42 }) }]);
  run(s, [{ op: "delete", ids: ["a"] }]);
  const r = run(s, [{ op: "restore", ids: ["a"] }]);
  expect(r.elements[0]).toMatchObject({ isDeleted: false, x: 42, version: 5 });
  expect(s.element("b", "a")?.deletedAt).toBeNull();
  expect(run(s, [{ op: "restore", ids: ["a"] }]).results).toEqual([{ status: "noop", id: "a" }]);
  expect(el(s, "a").version).toBe(5);
  // The pure helpers agree with the engine.
  const e = rect("x");
  const dead = tombstone(e, 9);
  expect(dead).toMatchObject({ isDeleted: true, version: 4, updated: 9 });
  expect(revive(dead, 10)).toMatchObject({ isDeleted: false, version: 5, updated: 10 });
});

test("every committed change moves the version up and changes the nonce", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a") }]);
  let random = 1;
  const rnd = () => {
    random = (random * 48271) % 2147483647;
    return random / 2147483647;
  };
  const ops: Op[] = [
    { op: "set", id: "a", fields: { x: 1 } },
    { op: "delete", ids: ["a"] },
    { op: "restore", ids: ["a"] },
    { op: "set", id: "a", fields: { y: 2 }, base: { version: 0, nonce: 0 }, clock: { version: 1, nonce: 1 } },
  ];
  let prev = clockOf(el(s, "a"));
  for (let i = 0; i < 100; i++) {
    run(s, [ops[i % ops.length] as Op], { random: rnd });
    const next = clockOf(el(s, "a"));
    expect(next.version).toBeGreaterThan(prev.version);
    expect(next.nonce).not.toBe(prev.nonce);
    prev = next;
  }
});

test("reconcile picks the same copy regardless of order", () => {
  const a = rect("e", { version: 4, versionNonce: 10, x: 1 });
  const b = rect("e", { version: 4, versionNonce: 3, x: 2 });
  const c = rect("e", { version: 5, versionNonce: 99, x: 3 });
  expect(reconcile(a, b)).toBe(b);
  expect(reconcile(b, a)).toBe(b);
  expect(reconcile(a, c)).toBe(c);
  expect(reconcile(c, b)).toBe(c);
});

test("garbage collection removes tombstones past the 30-day default horizon only", () => {
  const s = fresh();
  run(s, [
    { op: "create", element: rect("old") },
    { op: "create", element: rect("young") },
    { op: "create", element: rect("live") },
  ]);
  expect(s.board("b")?.gcHorizonMs).toBe(GC_HORIZON_MS);
  const t0 = 10 * DAY;
  run(s, [{ op: "delete", ids: ["old"] }], { at: t0 });
  const delRev = s.board("b")?.rev as number;
  run(s, [{ op: "delete", ids: ["young"] }], { at: t0 + 20 * DAY });
  // Just inside the horizon: nothing goes.
  expect(collectGarbage(s, "b", { now: t0 + 30 * DAY })?.purged).toEqual([]);
  const report = collectGarbage(s, "b", { now: t0 + 30 * DAY + 1 });
  expect(report).toMatchObject({ purged: ["old"], gcRev: delRev });
  expect(s.element("b", "old")).toBeNull();
  expect(s.element("b", "young")?.element.isDeleted).toBe(true);
  expect(s.element("b", "live")?.element.isDeleted).toBe(false);
  expect(s.board("b")?.gcRev).toBe(delRev);
  // Live elements are never collected, however old.
  collectGarbage(s, "b", { now: t0 + 1000 * DAY });
  expect(s.element("b", "live")).not.toBeNull();
  expect(s.element("b", "young")).toBeNull();
  expect(collectGarbage(s, "missing")).toBeNull();
});

test("the horizon is configurable per board and per run", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a") }], { gcHorizonMs: DAY });
  expect(s.board("b")?.gcHorizonMs).toBe(DAY);
  run(s, [{ op: "delete", ids: ["a"] }], { at: 0 });
  expect(collectGarbage(s, "b", { now: DAY - 1 })?.purged).toEqual([]);
  expect(collectGarbage(s, "b", { now: DAY + 1 })?.purged).toEqual(["a"]);
  run(s, [{ op: "create", element: rect("c") }]);
  run(s, [{ op: "delete", ids: ["c"] }], { at: 0 });
  expect(collectGarbage(s, "b", { now: 10, horizonMs: 5 })?.purged).toEqual(["c"]);
});

test("a client resuming from before the newest collected delete needs a snapshot", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a") }, { op: "create", element: rect("z") }]);
  const epoch = s.board("b")?.epoch as string;
  run(s, [{ op: "delete", ids: ["a"] }], { at: 0 }); // rev 2
  run(s, [{ op: "set", id: "z", fields: { x: 3 } }]); // rev 3
  expect(resumable(s.board("b") as never, { epoch, rev: 1 })).toBe(true);
  collectGarbage(s, "b", { now: GC_HORIZON_MS + 1 });
  const board = s.board("b") as never;
  expect(resumable(board, { epoch, rev: 1 })).toBe(false);
  expect(resumable(board, { epoch, rev: 2 })).toBe(true);
  expect(resumable(board, { epoch, rev: 3 })).toBe(true);
  expect(resumable(board, { epoch, rev: 4 })).toBe(false);
  expect(resumable(board, { epoch: "other", rev: 3 })).toBe(false);
});

test("tx rows are trimmed after the retention window; the dedupe window goes with them", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a") }], { at: 0 });
  run(s, [{ op: "set", id: "a", fields: { x: 1 } }], { at: TX_RETENTION_MS });
  const report = collectGarbage(s, "b", { now: TX_RETENTION_MS + 1 });
  expect(report?.trimmedTx).toBe(1);
  expect((s.db.query("SELECT count(*) AS n FROM tx").get() as { n: number }).n).toBe(1);
});

test("garbage collection is atomic with the gc horizon update", () => {
  const s = fresh();
  run(s, [{ op: "create", element: rect("a") }]);
  run(s, [{ op: "delete", ids: ["a"] }], { at: 0 });
  const broken = Object.assign(Object.create(s), {
    setGcRev() {
      throw new Error("boom");
    },
  }) as SqliteStore;
  expect(() => collectGarbage(broken, "b", { now: GC_HORIZON_MS + 1 })).toThrow("boom");
  expect(s.element("b", "a")).not.toBeNull();
  expect(s.board("b")?.gcRev).toBe(0);
});
