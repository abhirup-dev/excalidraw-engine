import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Ack, applyTx, type Op, type OpResult } from "../src/core/tx.ts";
import { type CanonicalElement, type Clock, clockOf } from "../src/protocol/index.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8")) as {
  elements: CanonicalElement[];
};
const proto = fixture.elements.find((e) => e.type === "rectangle") as CanonicalElement;
const rect = (id: string, extra: Partial<CanonicalElement> = {}): CanonicalElement => ({
  ...structuredClone(proto),
  id,
  boundElements: null,
  version: 1,
  versionNonce: 7,
  isDeleted: false,
  ...extra,
});

let seq = 0;
const send = (s: SqliteStore, client: string, ops: Op[], random?: () => number): Ack => {
  const o = applyTx(
    s,
    "b",
    { id: `t${++seq}`, client, ops },
    { create: true, now: () => 1, ...(random ? { random } : {}) },
  );
  if (!o.ok) throw new Error(o.message);
  return o;
};
const fresh = () => new SqliteStore(openDatabase(":memory:"));
const get = (s: SqliteStore, id = "a") => s.element("b", id)?.element as CanonicalElement;
const set = (id: string, fields: Record<string, unknown>, base?: Clock, clock?: Clock): Op => ({
  op: "set",
  id,
  fields,
  ...(base ? { base } : {}),
  ...(clock ? { clock } : {}),
});

test("concurrent sets on different fields both survive", () => {
  const s = fresh();
  send(s, "A", [{ op: "create", element: rect("a", { x: 0, y: 0 }) }]);
  const base = clockOf(get(s));
  const a = send(s, "A", [set("a", { x: 10 }, base, { version: 2, nonce: 100 })]);
  const b = send(s, "B", [set("a", { y: 20 }, base, { version: 2, nonce: 200 })]);
  expect(a.results[0]).toEqual({ status: "ok", id: "a" });
  expect(b.results[0]).toEqual({ status: "rebased", id: "a" });
  expect(get(s)).toMatchObject({ x: 10, y: 20, version: 3 });
});

test("two writers on one field: later arrival wins and is flagged", () => {
  const s = fresh();
  send(s, "A", [{ op: "create", element: rect("a", { x: 0 }) }]);
  const base = clockOf(get(s));
  send(s, "A", [set("a", { x: 10 }, base, { version: 2, nonce: 100 })]);
  const b = send(s, "B", [set("a", { x: 20, y: 5 }, base, { version: 2, nonce: 200 })]);
  expect(b.results[0]).toEqual({ status: "rebased", id: "a", overwrote: ["x"] });
  expect(get(s)).toMatchObject({ x: 20, y: 5 });
  expect(b.elements[0]).toEqual(get(s));
});

test("no flag when the writer had seen the change, wrote the same value, or overwrote itself", () => {
  const s = fresh();
  send(s, "A", [{ op: "create", element: rect("a", { x: 0 }) }]);
  const base = clockOf(get(s));
  send(s, "A", [set("a", { x: 10 }, base, { version: 2, nonce: 100 })]);
  // Based on the clock after A's change: seen, so no conflict (and the fast path applies).
  const seen = send(s, "B", [set("a", { x: 11 }, clockOf(get(s)), { version: 3, nonce: 300 })]);
  expect(seen.results[0]).toEqual({ status: "ok", id: "a" });
  // Stale base but the same value as stored: nothing was lost.
  const same = send(s, "C", [set("a", { x: 11 }, base)]);
  expect(same.results[0]?.overwrote).toBeUndefined();
  // Stale base, but the last writer of x is this client itself (its earlier edit was rebased).
  const own = send(s, "C", [set("a", { x: 12 }, base)]);
  expect(own.results[0]?.overwrote).toBeUndefined();
  // Agents send no base: later arrival wins silently.
  const agent = send(s, "agent", [set("a", { x: 13 })]);
  expect(agent.results[0]).toEqual({ status: "rebased", id: "a" });
  expect(get(s).x).toBe(13);
});

test("fields a set didn't name are never overwritten, and field history survives delete and restore", () => {
  const s = fresh();
  send(s, "A", [{ op: "create", element: rect("a", { x: 0, y: 0, strokeColor: "#000" }) }]);
  const base = clockOf(get(s));
  send(s, "A", [set("a", { strokeColor: "#f00" }, base)]);
  send(s, "A", [{ op: "delete", ids: ["a"] }]);
  send(s, "A", [{ op: "restore", ids: ["a"] }]);
  const b = send(s, "B", [set("a", { strokeColor: "#00f", x: 9 }, base)]);
  expect(b.results[0]?.overwrote).toEqual(["strokeColor"]);
  expect(get(s)).toMatchObject({ strokeColor: "#00f", x: 9, y: 0 });
  // A set on a tombstone is `gone`, never merged.
  send(s, "A", [{ op: "delete", ids: ["a"] }]);
  expect(send(s, "B", [set("a", { x: 1 }, base)]).results[0]?.status).toBe("gone");
  // Re-creating starts a fresh field history.
  send(s, "A", [{ op: "create", element: rect("a", { x: 0 }) }]);
  expect(send(s, "B", [set("a", { x: 5 }, base)]).results[0]?.overwrote).toBeUndefined();
});

// ---- Property test: random interleavings of three clients against one server converge. ----

/** Park-Miller PRNG, seeded per run so a failure is reproducible. */
const prng = (seed: number) => {
  let state = seed % 2147483647 || 1;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
};

type Msg = { rev: number; elements: readonly CanonicalElement[]; ack?: string; results?: readonly OpResult[] };
interface Pending {
  readonly id: string;
  readonly ops: Op[];
}
interface Client {
  readonly name: string;
  /** Server state as of `rev`, from snapshot, deltas and acks applied in order. */
  readonly confirmed: Map<string, CanonicalElement>;
  rev: number;
  readonly outbox: Pending[];
  readonly inFlight: Pending[];
  readonly inbox: Msg[];
}

/** What the client shows: confirmed state with its unacknowledged edits applied optimistically. */
function view(c: Client): Map<string, CanonicalElement> {
  const v = new Map(c.confirmed);
  for (const p of [...c.inFlight, ...c.outbox])
    for (const op of p.ops) {
      if (op.op === "set") {
        const e = v.get(op.id);
        if (e && !e.isDeleted && op.clock)
          v.set(op.id, { ...e, ...op.fields, version: op.clock.version, versionNonce: op.clock.nonce });
      } else if (op.op === "delete" || op.op === "restore") {
        for (const id of op.ids) {
          const e = v.get(id);
          if (e) v.set(id, { ...e, isDeleted: op.op === "delete", version: e.version + 1 });
        }
      }
    }
  return v;
}

const FIELDS = ["x", "y", "width", "strokeColor", "opacity"] as const;
const value = (f: (typeof FIELDS)[number], r: () => number) =>
  f === "strokeColor"
    ? ["#000", "#f00", "#0f0", "#00f"][Math.floor(r() * 4)]
    : f === "opacity"
      ? 10 + Math.floor(r() * 90)
      : Math.floor(r() * 500);

function simulate(seed: number) {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const s = fresh();
  const ids = ["e1", "e2", "e3"];
  const setup = applyTx(
    s,
    "b",
    { id: "setup", client: "seed", ops: ids.map((id) => ({ op: "create", element: rect(id) }) as Op) },
    { create: true, now: () => 0, random: r },
  );
  if (!setup.ok) throw new Error(setup.message);
  const clients: Client[] = ["A", "B", "C"].map((name) => ({
    name,
    confirmed: new Map(setup.elements.map((e) => [e.id, e])),
    rev: setup.rev,
    outbox: [],
    inFlight: [],
    inbox: [],
  }));
  // The test's own record of the last applied write per field, to check later-arrival-wins and the conflict flag.
  const lastWrite = new Map<string, { client: string; clock: Clock; value: unknown }>();
  let n = 0;
  let flagged = 0;

  const edit = (c: Client) => {
    const v = view(c);
    const id = pick(ids);
    const e = v.get(id) as CanonicalElement;
    const roll = r();
    let op: Op;
    if (e.isDeleted || roll < 0.1) op = e.isDeleted ? { op: "restore", ids: [id] } : { op: "delete", ids: [id] };
    else {
      const fields: Record<string, unknown> = {};
      for (const f of FIELDS) if (r() < 0.35) fields[f] = value(f, r);
      if (!Object.keys(fields).length) fields.x = value("x", r);
      const base = clockOf(e);
      op = { op: "set", id, fields, base, clock: { version: base.version + 1, nonce: 1 + Math.floor(r() * 2 ** 30) } };
    }
    c.outbox.push({ id: `${c.name}-${++n}`, ops: [op] });
  };

  const deliverUp = (c: Client) => {
    const p = c.outbox.shift() as Pending;
    c.inFlight.push(p);
    const before = new Map(ids.map((id) => [id, s.element("b", id)?.element as CanonicalElement]));
    const o = applyTx(s, "b", { id: p.id, client: c.name, ops: p.ops }, { now: () => 0, random: r });
    if (!o.ok) throw new Error(`seed ${seed}: nack ${o.message}`);
    const [op] = p.ops;
    const [res] = o.results;
    if (op?.op === "set" && res && (res.status === "ok" || res.status === "rebased")) {
      const after = s.element("b", op.id)?.element as CanonicalElement;
      const expected: string[] = [];
      for (const [f, val] of Object.entries(op.fields)) {
        const key = `${op.id}.${f}`;
        const prior = lastWrite.get(key);
        const base = op.base as Clock;
        const seen =
          !prior ||
          prior.clock.version < base.version ||
          (prior.clock.version === base.version && prior.clock.nonce === base.nonce);
        const was = (before.get(op.id) as CanonicalElement)[f];
        const changedClock = clockOf(before.get(op.id) as CanonicalElement);
        const stale = !(changedClock.version === base.version && changedClock.nonce === base.nonce);
        if (stale && prior && prior.client !== c.name && !seen && JSON.stringify(was) !== JSON.stringify(val))
          expected.push(f);
        lastWrite.set(key, { client: c.name, clock: clockOf(after), value: val });
      }
      expect(res.overwrote ?? [], `seed ${seed} conflict flag`).toEqual(expected);
      flagged += expected.length;
    }
    for (const other of clients)
      if (other === c || !o.noop)
        other.inbox.push(
          other === c
            ? { rev: o.rev, elements: o.elements, ack: p.id, results: o.results }
            : { rev: o.rev, elements: o.elements },
        );
  };

  const deliverDown = (c: Client) => {
    const m = c.inbox.shift() as Msg;
    // Only the author receives a no-op receipt, at the current revision.
    const noop = m.ack && m.results?.every((r) => ["missing", "gone", "exists", "noop"].includes(r.status));
    expect(m.rev, `seed ${seed} rev order`).toBe(c.rev + (noop ? 0 : 1));
    c.rev = m.rev;
    for (const e of m.elements) c.confirmed.set(e.id, e);
    if (m.ack) {
      const i = c.inFlight.findIndex((p) => p.id === m.ack);
      expect(i, `seed ${seed} ack for an in-flight tx`).toBe(0);
      c.inFlight.splice(i, 1);
    }
  };

  const steps = 10 + Math.floor(r() * 40);
  for (let i = 0; i < steps; i++) {
    const c = pick(clients);
    const choice = r();
    if (choice < 0.4) edit(c);
    else if (choice < 0.7 && c.outbox.length) deliverUp(c);
    else if (c.inbox.length) deliverDown(c);
  }
  // Drain the network in random order until quiet.
  for (;;) {
    const ready = clients.flatMap((c) => [
      ...(c.outbox.length ? [() => deliverUp(c)] : []),
      ...(c.inbox.length ? [() => deliverDown(c)] : []),
    ]);
    if (!ready.length) break;
    pick(ready)();
  }

  const server = new Map(s.elements("b", { includeDeleted: true }).map((x) => [x.element.id, x.element]));
  for (const c of clients) {
    expect(c.rev, `seed ${seed} client ${c.name} rev`).toBe(s.board("b")?.rev as number);
    expect(view(c), `seed ${seed} client ${c.name} view`).toEqual(server);
  }
  // Later arrival wins: every field holds the value of the last applied write to it (unless deleted, content kept).
  for (const [key, w] of lastWrite) {
    const [id, f] = key.split(".") as [string, string];
    expect((server.get(id) as CanonicalElement)[f], `seed ${seed} ${key}`).toEqual(w.value);
  }
  return { writes: lastWrite.size, flagged };
}

test("1,000 random interleavings of three clients converge, later arrival wins, conflicts are flagged", () => {
  let writes = 0;
  let flagged = 0;
  for (let seed = 1; seed <= 1000; seed++) {
    const run = simulate(seed * 7919);
    writes += run.writes;
    flagged += run.flagged;
  }
  // The runs really exercise concurrency: plenty of fields written, and many genuine overwrites flagged.
  expect(writes).toBeGreaterThan(1000);
  expect(flagged).toBeGreaterThan(100);
  console.log(`property test: ${writes} field writes, ${flagged} conflicts flagged`);
});
