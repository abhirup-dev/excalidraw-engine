// The client outbox (client/outbox.ts): durable queue over memory, file and IndexedDB storage, the cap, epoch-change
// recovery, and replay through the session: edits made offline (or whose ack was lost) apply exactly once.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { FileStorage } from "../client/outbox-file.ts";
import { IndexedDbStorage } from "../client/outbox-idb.ts";
import {
  MemoryStorage,
  memoryLocks,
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

test("file storage: a directory per outbox, one atomic file per transaction, a recovery file a person can read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outbox-"));
  const storage = new FileStorage(join(dir, "nested"));
  const rec = await roundTrip(storage);
  expect(rec.location.startsWith(join(dir, "nested", "recovery-k-"))).toBe(true);
  expect(JSON.parse(readFileSync(rec.location, "utf8")).txs[0].id).toBe("two");
  const files = readdirSync(join(dir, "nested"));
  expect(files.filter((f) => f.startsWith("outbox-")).sort()).toEqual(["outbox-k"]); // opening "other" writes nothing
  expect(readdirSync(join(dir, "nested", "outbox-k"))).toEqual(["epoch.json"]); // every tx acked or recovered
  expect(storage.path(outboxKey("ws://h:1/v2", "a/b"))).toContain("outbox-ws_h_1_v2_a_b");

  const box = await Outbox.open(storage, "per-tx");
  box.add(tx("a"), "e1");
  box.add(tx("b"), "e1");
  box.add(tx("c"), "e1");
  box.remove("b");
  await box.flush();
  const txFiles = readdirSync(storage.path("per-tx")).filter((f) => f.startsWith("tx-"));
  expect(txFiles.length).toBe(2);
  expect(readdirSync(storage.path("per-tx")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  expect((await Outbox.open(storage, "per-tx")).list().map((t) => t.id)).toEqual(["a", "c"]);
});

test("every queue change is one record write, never the whole queue", async () => {
  const inner = new MemoryStorage();
  const calls: string[] = [];
  const counting: OutboxStorage = {
    load: (k) => inner.load(k),
    putTx: async (k, seq, t) => {
      calls.push(`put ${seq} ${t.id}`);
      return inner.putTx(k, seq, t);
    },
    deleteTx: async (k, seq) => {
      calls.push(`delete ${seq}`);
      return inner.deleteTx(k, seq);
    },
    setEpoch: async (k, e) => {
      calls.push(`epoch ${e}`);
      return inner.setEpoch(k, e);
    },
    saveRecovery: (r) => inner.saveRecovery(r),
  };
  const box = await Outbox.open(counting, "k");
  for (const id of ["a", "b", "c"]) box.add(tx(id), "e1");
  box.remove("a");
  box.settle("e1");
  await box.flush();
  expect(calls).toEqual(["epoch e1", "put 1 a", "put 2 b", "put 3 c", "delete 1"]);
  // Reopened, numbering continues after the highest record.
  const again = await Outbox.open(counting, "k");
  again.add(tx("d"), "e1");
  await again.flush();
  expect(calls.at(-1)).toBe("put 4 d");
});

test("storage write errors show in the session status until nothing queued is at risk", async () => {
  const inner = new MemoryStorage();
  let failing = true;
  const flaky: OutboxStorage = {
    load: (k) => inner.load(k),
    putTx: async (k, seq, t) => {
      if (failing) throw new Error("disk full");
      return inner.putTx(k, seq, t);
    },
    deleteTx: (k, seq) => inner.deleteTx(k, seq),
    setEpoch: (k, e) => inner.setEpoch(k, e),
    saveRecovery: (r) => inner.saveRecovery(r),
  };
  const outbox = await Outbox.open(flaky, "k");
  const statuses: (string | null)[] = [];
  const s = new Session({
    create: true,
    url: "ws://nowhere/v2",
    board: "b",
    client: { id: "c", kind: "web" },
    outbox,
    onStatus: (st) => statuses.push(st.storageError),
  });
  expect(s.status.storageError).toBeNull();
  const id = s.transact([{ op: "delete", ids: ["x"] }]);
  await expect(outbox.flush()).rejects.toThrow("disk full");
  expect(s.status.storageError).toBe("Could not save queued edits: disk full");
  expect(statuses.at(-1)).toBe("Could not save queued edits: disk full");
  // Acknowledged (the queue is empty) and the next write succeeds: nothing is at risk any more.
  failing = false;
  outbox.remove(id);
  await outbox.flush().catch(() => {});
  expect(s.status.storageError).toBeNull();
  expect(statuses.at(-1)).toBeNull();
});

test("two tabs on one board keep separate outboxes; a tab gets its own back after a reload", async () => {
  const storage = new MemoryStorage();
  const base = outboxKey("ws://h/v2", "board");
  const locks = memoryLocks();
  const tabA = await Outbox.claim(storage, base, locks);
  const tabB = await Outbox.claim(storage, base, locks);
  expect([tabA.key, tabB.key]).toEqual([base, `${base}#2`]);
  tabA.add(tx("from-a"), "e1");
  tabB.add(tx("from-b"), "e1");
  await tabA.close();
  await tabB.close();
  expect((await Outbox.open(storage, base)).list().map((t) => t.id)).toEqual(["from-a"]);
  expect((await Outbox.open(storage, `${base}#2`)).list().map((t) => t.id)).toEqual(["from-b"]);
});

test("cloned tabs race for slots, expired owners cannot send, erase or replace recovered rows", async () => {
  const idb = new IDBFactory();
  let now = 0;
  const timers = { setInterval: () => 0, clearInterval: () => {}, now: () => now, ttlMs: 1000 };
  const open = () => new IndexedDbStorage("clones", idb).claim("b", timers);
  const [a, b] = await Promise.all([open(), open()]);
  expect(a.key).not.toBe(b.key);
  a.add(tx("first"), "e");
  b.add(tx("second"), "e");
  await Promise.all([a.flush(), b.flush()]);
  now = 2000;
  const [c, d] = await Promise.all([open(), open()]);
  expect([...c.list(), ...d.list()].map((t) => t.id).sort()).toEqual(["first", "second"]);
  let sends = 0;
  a.sendWhenOwned(() => sends++);
  a.remove("first");
  a.add(tx("stale"), "e");
  await expect(a.flush()).rejects.toThrow("ownership");
  expect(sends).toBe(0);
  await a.close();
  const replacement = c.key === a.key ? c : d;
  replacement.sendWhenOwned(() => sends++);
  await replacement.flush();
  expect(sends).toBe(1);
  const rows = await new IndexedDbStorage("clones", idb).load(a.key);
  expect(rows?.txs.map((r) => r.tx.id)).toEqual(["first"]);
  await Promise.all([b.close(), c.close(), d.close()]);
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
    create: true,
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
  await storage.setEpoch(key, "gone-epoch");
  await storage.putTx(key, 1, tx("stale"));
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

for (const fault of ["save", "delete", "epoch"])
  test("failed recovery never relabels queued edits: " + fault, async () => {
    const disk = new MemoryStorage();
    const box = await Outbox.open(disk, "k");
    box.add(tx("one"), "old");
    box.add(tx("two"), "old");
    await box.flush();
    const fail = async () => {
      throw new Error("injected " + fault);
    };
    if (fault === "save") disk.saveRecovery = fail;
    if (fault === "delete") {
      const del = disk.deleteTx.bind(disk);
      disk.deleteTx = (key, seq) => (seq === 2 ? fail() : del(key, seq));
    }
    if (fault === "epoch") disk.setEpoch = fail;
    const recovery = box.settle("new")!;
    box.settle("new");
    await expect(recovery).rejects.toThrow("injected");
    await box.flush().catch(() => {});
    const reopened = await Outbox.open(disk, "k");
    expect(reopened.epoch).toBe("old");
    expect(box.storageError).toContain("injected");
    const all = new Set([...reopened.list(), ...disk.recoveries.flatMap((r) => r.txs)].map((t) => t.id));
    expect([...all].sort()).toEqual(["one", "two"]);
    expect(() => box.add(tx("later"), "new")).toThrow("injected");
  });

test("an IndexedDB abort after recovery request success leaves the old rows intact", async () => {
  const storage = new IndexedDbStorage("abort-after-success", new IDBFactory());
  const box = await Outbox.open(storage, "k");
  box.add(tx("old"), "before");
  await box.flush();
  const proto = IDBObjectStore.prototype;
  const original = proto.add;
  try {
    proto.add = function (this: typeof proto, ...args: Parameters<typeof original>) {
      const request = original.apply(this, args);
      if (this.name === "recovery") request.addEventListener("success", () => this.transaction.abort());
      return request;
    };
    await expect(box.settle("after")!).rejects.toThrow("aborted");
  } finally {
    proto.add = original;
  }
  expect(await storage.recoveries()).toEqual([]);
  const again = await Outbox.open(storage, "k");
  expect(again.epoch).toBe("before");
  expect(again.list().map((t) => t.id)).toEqual(["old"]);
  storage.close();
});

test("failed IndexedDB open cancels renewal and allows immediate reclaim before TTL", async () => {
  const db = new IDBFactory();
  const first = new IndexedDbStorage("bad-load", db);
  let active = 0;
  const options = {
    now: () => 0,
    setInterval: () => ++active,
    clearInterval: () => {
      active--;
    },
  };
  first.load = async () => {
    throw new Error("bad load");
  };
  await expect(first.claim("k", options)).rejects.toThrow("bad load");
  expect(active).toBe(0);
  const next = await new IndexedDbStorage("bad-load", db).claim("k", options);
  expect(next.key).toBe("k");
  await next.close();
  expect(active).toBe(0);
});

test("cleanup failure cannot mask the original outbox load failure", async () => {
  const storage = new MemoryStorage();
  storage.load = async () => {
    throw new Error("bad load");
  };
  let released = false;
  await expect(
    Outbox.claim(storage, "k", {
      tryHold: async () => async () => {
        released = true;
        throw new Error("cleanup failed");
      },
    }),
  ).rejects.toThrow("bad load");
  expect(released).toBe(true);
});

test("an unclean reload revisits an expired slot exactly once without taking a live owner's queue", async () => {
  const { watchAbandoned } = await import("../client/recover-outbox.ts");
  const idb = new IDBFactory();
  const board = "revisit";
  const base = outboxKey(engine.url, board);
  const row = await engine.boards.lifecycle(board, "create");
  let now = 0;
  const timers = { now: () => now, ttlMs: 100, setInterval: () => 0, clearInterval: () => {} };
  const store = () => new IndexedDbStorage("abandoned", idb);
  const abandoned = await store().claim(base, timers);
  abandoned.add({ id: "persisted", ops: [{ op: "create", element: rect("old") }] }, row.epoch!);
  await abandoned.flush();
  now = 60;
  const current = await store().claim(base, timers);
  expect(current.list()).toHaveLength(0);
  current.add({ id: "active", ops: [{ op: "create", element: rect("new") }] }, row.epoch!);
  await current.flush();
  const options = { url: engine.url, board, client: { id: "reload", kind: "web" as const }, onWarning: () => {} };
  const stop = watchAbandoned(options, store, timers, 10);
  const other = watchAbandoned(options, store, timers, 10);
  try {
    await Bun.sleep(40);
    expect(engine.boards.revision(board)?.rev).toBe(0);
    now = 120;
    await until(() => engine.boards.revision(board)?.rev === 1, "automatic recovery");
    await until(asyncCheck, "recovered");
    function asyncCheck() {
      return engine.boards
        .read(board)
        .shorthandElements()
        .some((e) => e.id === "old");
    }
    await Bun.sleep(80);
    expect(engine.boards.revision(board)?.rev).toBe(1);
    expect((await store().load(abandoned.key))?.txs).toEqual([]);
    expect((await store().load(current.key))?.txs.map((t) => t.tx.id)).toEqual(["active"]);
  } finally {
    stop();
    other();
    await current.close();
  }
});

for (const delayed of [false, true, "in-flight"] as const)
  test("expired offline edits cannot overwrite a newer acknowledged edit, delayed handshake=" + delayed, async () => {
    const { watchAbandoned } = await import("../client/recover-outbox.ts");
    const idb = new IDBFactory();
    const board = "newer-edit-" + delayed;
    const base = outboxKey(engine.url, board);
    const row = await engine.boards.lifecycle(board, "create");
    let now = 0;
    const timers = { now: () => now, ttlMs: 100, setInterval: () => 0, clearInterval: () => {} };
    const store = () => new IndexedDbStorage("newer", idb);
    const seed = new Session({ url: engine.url, board, client: { id: "seed", kind: "web" } });
    seed.start();
    await until(() => seed.status.state === "live", "seed");
    seed.transact([{ op: "create", element: rect("card") }]);
    await until(() => seed.status.rev === 1, "seeded");
    seed.stop();
    const old = await store().claim(base, timers);
    old.add({ id: "older", ops: [{ op: "set", id: "card", fields: { x: 10 } }] }, row.epoch!);
    await old.flush();
    now = 60;
    const current = await store().claim(base, timers);
    now = 120;
    const reclaimed = delayed ? await store().claim(base, timers, true) : undefined;
    const recovered: Recovery[] = [];
    const opts = {
      url: engine.url,
      board,
      client: { id: "same-install", kind: "web" as const },
      onRecovery: (r: Recovery) => recovered.push(r),
    };
    const session = new Session({ ...opts, outbox: current });
    session.start();
    await until(() => session.status.state === "live", "connected");
    let release: (() => void) | undefined;
    const replay = reclaimed
      ? new Session({
          ...opts,
          outbox: reclaimed,
          socket: (url) => {
            const ws = new WebSocket(url);
            const send = ws.send.bind(ws);
            ws.send = (d: string) => {
              if (delayed === "in-flight" && d.includes('"type":"tx"')) release = () => send(d);
              else send(d);
            };
            return ws as unknown as SocketLike;
          },
        })
      : undefined;
    if (delayed === "in-flight") {
      replay?.start();
      await until(() => !!release, "held recovered transaction");
    }
    session.transact([{ op: "set", id: "card", fields: { x: 20 } }]);
    await until(() => session.status.rev === 2, "newer acknowledged");
    await current.flush();
    now = 120;
    if (delayed === "in-flight") release?.();
    else replay?.start();
    const stop = replay ? () => replay.stop() : watchAbandoned(opts, store, timers, 10);
    try {
      await until(() => recovered.length > 0 || engine.boards.revision(board)?.rev === 3, "recover stale edit");
      expect(engine.boards.read(board).shorthandElement("card").x).toBe(20);
      expect(recovered[0]?.txs[0]?.id).toBe("older");
      expect((await store().recoveries())[0]?.txs[0]?.id).toBe("older");
      expect((await store().load(old.key))?.txs).toEqual([]);
    } finally {
      stop();
      await reclaimed?.close();
      session.stop();
      await current.close();
    }
  });
