// The client outbox (client/outbox.ts): durable queue over memory, file and IndexedDB storage, the cap, epoch-change
// recovery, and replay through the session: edits made offline (or whose ack was lost) apply exactly once.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { FileStorage } from "../client/outbox-file.ts";
import { IndexedDbStorage } from "../client/outbox-idb.ts";
import {
  MemoryStorage,
  Outbox,
  OutboxFullError,
  type OutboxStorage,
  outboxKey,
  type PendingTx,
  type Recovery,
} from "../client/outbox.ts";
import { type Ack, Session, type SessionOptions, type SocketLike } from "../client/session.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const engine = startEngine();
afterAll(engine.stop);

const tx = (id: string, n = 1): PendingTx => ({
  id,
  ops: Array.from({ length: n }, (_, i) => ({ op: "delete" as const, ids: [`${id}-${i}`] })),
});

async function roundTrip(storage: OutboxStorage) {
  const a = await Outbox.open(storage, "k");
  a.add(tx("one"), "e1");
  a.add(tx("two", 3), "e1");
  a.add(tx("one"), "e1"); // same id: queued once
  a.remove("missing");
  await a.flush();
  const b = await Outbox.open(storage, "k");
  expect(b.list().map((t) => t.id)).toEqual(["one", "two"]);
  expect(b.epoch).toBe("e1");
  expect(b.size.ops).toBe(4);
  b.remove("one");
  await b.flush();
  expect((await Outbox.open(storage, "k")).list().map((t) => t.id)).toEqual(["two"]);
  expect((await Outbox.open(storage, "other")).list()).toEqual([]);

  // A sync onto another epoch: nothing is replayed, the edits go to a recovery record.
  const c = await Outbox.open(storage, "k");
  expect(c.settle("e1")).toBeNull();
  const rec = (await c.settle("e2")) as Recovery;
  expect(rec).toMatchObject({ key: "k", epoch: "e1", newEpoch: "e2" });
  expect(rec.txs.map((t) => t.id)).toEqual(["two"]);
  expect(c.list()).toEqual([]);
  await c.flush();
  const d = await Outbox.open(storage, "k");
  expect(d.list()).toEqual([]);
  expect(d.epoch).toBe("e2");
  return rec;
}

test("memory storage: queue survives reopening, ids are unique, epoch change makes a recovery record", async () => {
  const storage = new MemoryStorage();
  const rec = await roundTrip(storage);
  expect(rec.location).toBe("memory:0");
  expect(storage.recoveries[0]?.txs).toHaveLength(1);
});

test("file storage: one atomic file per outbox and a recovery file a person can read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outbox-"));
  const storage = new FileStorage(join(dir, "nested"));
  const rec = await roundTrip(storage);
  expect(rec.location.startsWith(join(dir, "nested", "recovery-k-"))).toBe(true);
  expect(JSON.parse(readFileSync(rec.location, "utf8")).txs[0].id).toBe("two");
  const files = readdirSync(join(dir, "nested"));
  expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  expect(files.filter((f) => f.startsWith("outbox-")).sort()).toEqual(["outbox-k.json"]); // opening writes nothing
  expect(storage.path(outboxKey("ws://h:1/v2", "a/b"))).toContain("outbox-ws_h_1_v2_a_b.json");
});

test("IndexedDB storage: queue and recovery records persist across connections", async () => {
  const idb = new IDBFactory();
  const storage = new IndexedDbStorage("test-outbox", idb);
  const rec = await roundTrip(storage);
  expect(rec.location).toBe("indexeddb:test-outbox/recovery/1");
  storage.close();
  const again = new IndexedDbStorage("test-outbox", idb);
  expect((await again.recoveries()).map((r) => r.txs.map((t) => t.id))).toEqual([["two"]]);
  expect((await Outbox.open(again, "k")).epoch).toBe("e2");
  again.close();
});

test("the cap refuses an add past the op or byte limit; an ack makes room", () => {
  const box = Outbox.memory({ maxOps: 5 });
  box.add(tx("a", 3), null);
  expect(() => box.add(tx("b", 3), null)).toThrow(OutboxFullError);
  expect(box.full).toBe(true);
  box.add(tx("c", 2), null); // still fits
  box.remove("a");
  expect(box.full).toBe(false);
  box.add(tx("b", 3), null);
  expect(box.size.ops).toBe(5);

  const small = Outbox.memory({ maxBytes: 200 });
  small.add(tx("x"), null);
  expect(() => small.add(tx("y", 10), null)).toThrow(/Outbox full/);
});

test("edits queued before any sync (epoch unknown) are kept and replayed, not recovered", () => {
  const box = Outbox.memory();
  box.add(tx("early"), null);
  expect(box.settle("e9")).toBeNull();
  expect(box.list().map((t) => t.id)).toEqual(["early"]);
  expect(box.epoch).toBe("e9");
});

// ---- Through the session, against the engine. ----

function client(board: string, outbox: Outbox, extra: Partial<SessionOptions> = {}) {
  const elements = new Map<string, CanonicalElement>();
  const acks: Ack[] = [];
  const sockets: WebSocket[] = [];
  let dropAfterTx = false;
  const s = new Session({
    url: engine.url,
    board,
    client: { id: "outbox-client", kind: "web" },
    outbox,
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
    socket: (u) => {
      const ws = new WebSocket(u);
      const send = ws.send.bind(ws);
      // Simulates losing the connection right after a transaction left: the engine commits it, the ack is lost.
      ws.send = (d: string) => {
        send(d);
        if (dropAfterTx && d.includes('"type":"tx"')) {
          dropAfterTx = false;
          ws.close();
        }
      };
      sockets.push(ws);
      return ws as unknown as SocketLike;
    },
    onSnapshot: (st) => {
      elements.clear();
      for (const e of st.elements) elements.set(e.id, e);
    },
    onDelta: (d) => {
      for (const e of d.elements) elements.set(e.id, e);
    },
    onAck: (a) => {
      acks.push(a);
      for (const e of a.elements) elements.set(e.id, e);
    },
    ...extra,
  });
  return {
    s,
    elements,
    acks,
    sockets,
    dropNextTx: () => {
      dropAfterTx = true;
    },
    live: () => until(() => s.status.state === "live", `${board} live`),
  };
}

/** A plain observer: its revision is the board's. */
async function observe(board: string) {
  const o = client(board, Outbox.memory(), { client: { id: `obs-${crypto.randomUUID()}`, kind: "web" } });
  o.s.start();
  await o.live();
  return o;
}

test("edits made offline survive an app restart (file outbox) and are applied exactly once", async () => {
  const board = "ob-offline";
  const storage = new FileStorage(mkdtempSync(join(tmpdir(), "outbox-")));
  const key = outboxKey(engine.url, board);
  const firstOutbox = await Outbox.open(storage, key);
  const first = client(board, firstOutbox);
  first.s.start();
  await first.live();
  first.s.transact([{ op: "create", element: rect("seed") }]);
  await first.live();
  const since = { epoch: first.s.status.epoch as string, rev: first.s.status.rev as number };
  first.s.stop();

  // Offline: three edits go into the outbox only.
  first.s.transact([{ op: "create", element: rect("o1") }], { id: "off-1" });
  first.s.transact([{ op: "create", element: rect("o2") }], { id: "off-2" });
  first.s.transact([{ op: "set", id: "o1", fields: { x: 50 } }], { id: "off-3" });
  expect(first.s.status).toMatchObject({ state: "offline", pending: 3 });
  const obs = await observe(board);
  expect(obs.s.status.rev).toBe(1);

  // The app restarts once the outbox is on disk (saves are asynchronous: eng-2xt.3.36): a new session over the
  // same stored outbox and cached position.
  await firstOutbox.flush();
  const outbox = await Outbox.open(storage, key);
  expect(outbox.list().map((t) => t.id)).toEqual(["off-1", "off-2", "off-3"]);
  const second = client(board, outbox, { since });
  second.s.start();
  await second.live();
  expect(second.acks.map((a) => [a.id, a.rev, a.duplicate ?? false])).toEqual([
    ["off-1", 2, false],
    ["off-2", 3, false],
    ["off-3", 4, false],
  ]);
  await until(() => obs.s.status.rev === 4, "observer at rev 4");
  expect(obs.elements.get("o1")?.x).toBe(50);
  await outbox.flush();
  expect((await Outbox.open(storage, key)).list()).toEqual([]);
  second.s.stop();
  obs.s.stop();
});

test("a transaction whose ack was lost is resent with its id and applied once (duplicate ack)", async () => {
  const board = "ob-lost-ack";
  const c = client(board, Outbox.memory());
  c.s.start();
  await c.live();
  const obs = await observe(board);
  c.dropNextTx();
  c.s.transact([{ op: "create", element: rect("once") }], { id: "lost" });
  await until(() => c.sockets.length === 2, "reconnected");
  await c.live();
  expect(c.acks.map((a) => [a.id, a.duplicate ?? false])).toEqual([["lost", true]]);
  expect(c.s.status).toMatchObject({ rev: 1, pending: 0 });
  await until(() => obs.s.status.rev === 1, "observer rev 1");
  await Bun.sleep(30);
  expect(obs.s.status.rev).toBe(1); // committed once
  c.s.stop();
  obs.s.stop();
});

test("after an epoch change queued edits are not replayed: they become a recovery record", async () => {
  const board = "ob-epoch";
  const storage = new FileStorage(mkdtempSync(join(tmpdir(), "outbox-")));
  const key = outboxKey(engine.url, board);
  const obs = await observe(board);
  // An outbox left from an older life of this board.
  await storage.save(key, { version: 1, epoch: "gone-epoch", txs: [tx("stale")] });
  const recovered: Recovery[] = [];
  const c = client(board, await Outbox.open(storage, key), {
    since: { epoch: "gone-epoch", rev: 7 },
    onRecovery: (r) => recovered.push(r),
  });
  c.s.start();
  await c.live();
  await until(() => recovered.length === 1, "recovery");
  expect(recovered[0]).toMatchObject({ epoch: "gone-epoch", newEpoch: obs.s.status.epoch as string });
  expect(JSON.parse(readFileSync(recovered[0]?.location as string, "utf8")).txs[0].id).toBe("stale");
  expect(c.acks).toEqual([]);
  expect(c.s.status).toMatchObject({ pending: 0, state: "live" });
  c.s.stop();
  obs.s.stop();
});

test("at the cap the session turns read-only and says why; acks bring it back", async () => {
  const board = "ob-cap";
  const c = client(board, Outbox.memory({ maxOps: 2 }));
  c.s.start();
  await c.live();
  c.s.stop(); // offline, so nothing is acknowledged
  c.s.transact([{ op: "create", element: rect("a") }]);
  c.s.transact([{ op: "create", element: rect("b") }]);
  expect(() => c.s.transact([{ op: "create", element: rect("c") }])).toThrow(OutboxFullError);
  c.s.start();
  await c.live();
  expect(c.elements.has("b")).toBe(true);
  c.s.stop();
});

test("a full outbox shows read-only with the reason while synced", async () => {
  const board = "ob-cap-live";
  const c = client(board, Outbox.memory({ maxOps: 1 }));
  c.s.start();
  await c.live();
  c.s.transact([{ op: "create", element: rect("a") }]); // its ack has not arrived yet
  expect(() => c.s.transact([{ op: "create", element: rect("b") }])).toThrow(OutboxFullError);
  expect(c.s.status.state).toBe("read-only");
  expect(c.s.status.detail).toMatch(/^Outbox full: 1 ops/);
  await c.live();
  expect(c.s.status.detail).toBeNull();
  c.s.stop();
});
