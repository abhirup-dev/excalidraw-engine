// The shared session and the engine's frame limit (eng-2xt.18.20). MAX_MESSAGE_BYTES (4 MiB) is for a whole frame;
// the outbox takes 20 MiB and Herdr's socket 8 MiB, so the queue could hold what the engine refuses. A transaction
// whose frame is over the limit is refused before it is queued. One already queued (or grown by its replay guard)
// is never sent: it is saved as a recovery record and the queue goes on past it. Sent, the engine would answer
// `error too_large`, close the socket, and meet it again after every reconnect.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { FileStorage } from "../client/outbox-file.ts";
import { IndexedDbStorage } from "../client/outbox-idb.ts";
import {
  MemoryStorage,
  Outbox,
  type OutboxStorage,
  outboxKey,
  type PendingTx,
  type Recovery,
  type StoredOutbox,
} from "../client/outbox.ts";
import { Session, type SessionOptions, type SocketLike, type Timers, TxTooLargeError } from "../client/session.ts";
import { MAX_MESSAGE_BYTES } from "../src/protocol/index.ts";
import { parseClientMessage } from "../src/protocol/socket-schema.ts";
import { startEngine, until } from "./support/v2-engine.ts";

const scratch = mkdtempSync(join(tmpdir(), "frame-limit-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const BOARD = "frames";
const BASE = outboxKey("ws://engine/v2", BOARD);
const IDLE_MS = 30_000;

/** The frame the engine receives for `tx`, spelled out as the session builds it. */
const frameOf = (tx: PendingTx, ifRev?: number): string =>
  JSON.stringify({ type: "tx", board: BOARD, ...(ifRev === undefined ? {} : { ifRev }), ...tx });
const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * A `delete` of one nonexistent id (the engine answers a small noop ack), sized so its frame is exactly `target`
 * bytes: "é" for the bulk (two bytes each), then one "x" for an odd byte.
 */
function sized(target: number, id: string, ifRev?: number): PendingTx {
  const tx = (fill: string): PendingTx => ({
    id,
    ops: [{ op: "delete", ids: [fill] }],
    ...(ifRev === undefined ? {} : { ifRev }),
  });
  const need = target - bytes(frameOf(tx("")));
  expect(need).toBeGreaterThanOrEqual(0);
  return tx("é".repeat(Math.floor(need / 2)) + "x".repeat(need % 2));
}
const small = (id: string): PendingTx => ({ id, ops: [{ op: "delete", ids: [`${id}-target`] }] });
const ids = (stored: StoredOutbox | null) => (stored?.txs ?? []).map(({ tx }) => tx.id);

/** The part of the socket the session uses; keeps every frame as sent. */
class Socket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  readonly frames: string[] = [];
  send(data: string): void {
    this.frames.push(data);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  hear(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** The transaction frames as sent (each begins with its type). */
  txFrames(): string[] {
    return this.frames.filter((f) => f.startsWith('{"type":"tx"'));
  }
  txs(): { id: string; ifRev?: number }[] {
    return this.txFrames().map((f) => JSON.parse(f));
  }
}

/** Records the session's timers. A reconnect is the only timer that is not the idle check. */
class RecordedTimers implements Timers {
  private readonly cancelled: number[] = [];
  private readonly delays: number[] = [];
  set(_fn: () => void, ms: number): unknown {
    this.delays.push(ms);
    return this.delays.length;
  }
  clear(handle: unknown): void {
    this.cancelled.push(handle as number);
  }
  /** Delays of the timers still pending. */
  live(): number[] {
    return this.delays.filter((_, i) => !this.cancelled.includes(i + 1));
  }
}

function scripted(extra: Partial<SessionOptions> = {}) {
  const sockets: Socket[] = [];
  const timers = new RecordedTimers();
  const recovered: Recovery[] = [];
  const s = new Session({
    url: "ws://engine/v2",
    board: BOARD,
    client: { id: "me", kind: "web" },
    timers,
    random: () => 0.5,
    socket: () => {
      const ws = new Socket();
      sockets.push(ws);
      return ws;
    },
    onRecovery: (r) => recovered.push(r),
    ...extra,
  });
  const ws = () => sockets.at(-1) as Socket;
  /** Opens the socket and plays welcome plus an empty snapshot at `rev`. */
  const sync = (rev = 0) => {
    ws().open();
    ws().hear({
      type: "welcome",
      protocol: 2,
      server: { version: "x", instance: "i" },
      session: "s1",
      role: "owner",
      caps: [],
    });
    ws().hear({
      type: "snapshot",
      board: BOARD,
      epoch: "e1",
      rev,
      part: 1,
      parts: 1,
      elements: [],
      blocks: [],
      files: {},
      comments: [],
    });
  };
  const ack = (id: string) =>
    ws().hear({ type: "ack", board: BOARD, id, rev: 0, results: [], elements: [], blocks: [] });
  /** Nothing is waiting to reconnect. */
  const noRetry = () => expect(timers.live().filter((ms) => ms !== IDLE_MS)).toEqual([]);
  return { s, sockets, timers, recovered, ws, sync, ack, noRetry };
}

test("a transaction is refused before it is queued when its frame is over the limit; exactly at it passes", () => {
  const t = scripted();
  t.s.start();
  const edge = sized(MAX_MESSAGE_BYTES, "edge");
  t.s.transact(edge.ops, { id: edge.id });
  // Refused while offline too: queued, it could only be replayed into the same refusal.
  const over = sized(MAX_MESSAGE_BYTES + 1, "over");
  expect(() => t.s.transact(over.ops, { id: over.id })).toThrow(TxTooLargeError);
  expect(() => t.s.transact(over.ops, { id: over.id })).toThrow(/4194305 bytes, at most 4194304/);
  expect(t.s.status).toMatchObject({ state: "connecting", pending: 1 });

  t.sync();
  // The envelope counts: the transaction alone is 29 bytes under the limit, its frame exactly at it.
  expect(bytes(JSON.stringify(edge))).toBe(MAX_MESSAGE_BYTES - 29);
  expect(
    t
      .ws()
      .txs()
      .map((m) => m.id),
  ).toEqual(["edge"]);
  expect(t.ws().txFrames().map(bytes)).toEqual([MAX_MESSAGE_BYTES]);
});

test("size is UTF-8 bytes, as the engine counts a frame, not UTF-16 units", () => {
  const edge = sized(MAX_MESSAGE_BYTES, "edge");
  const over = sized(MAX_MESSAGE_BYTES + 1, "over");
  // About half the limit in characters (the envelope is ASCII), one byte over it in UTF-8.
  expect(frameOf(over).length).toBeLessThan(MAX_MESSAGE_BYTES / 2 + 100);
  expect(parseClientMessage(frameOf(edge))).toMatchObject({ ok: true });
  expect(parseClientMessage(frameOf(over))).toMatchObject({ ok: false, code: "too_large" });

  const t = scripted();
  t.s.start();
  t.sync();
  t.s.transact(edge.ops, { id: edge.id });
  expect(() => t.s.transact(over.ops, { id: over.id })).toThrow(TxTooLargeError);
  expect(t.s.status).toMatchObject({ state: "pending", pending: 1 });
  expect(t.ws().txFrames().map(bytes)).toEqual([MAX_MESSAGE_BYTES]);
});

const engine = startEngine();
afterAll(engine.stop);

test("through the engine: a frame just under the limit is acknowledged; a larger one never reaches the socket", async () => {
  const frames: string[] = [];
  const sockets: WebSocket[] = [];
  const s = new Session({
    create: true,
    url: engine.url,
    board: BOARD, // as sized() measures its frames
    client: { id: "frame-limit", kind: "web" },
    socket: (u) => {
      const ws = new WebSocket(u);
      const send = ws.send.bind(ws);
      ws.send = (d: string) => {
        frames.push(d);
        send(d);
      };
      sockets.push(ws);
      return ws as unknown as SocketLike;
    },
  });
  s.start();
  await until(() => s.status.state === "live", "live");
  // The ack echoes the id, so this keeps a little under the limit.
  const near = sized(MAX_MESSAGE_BYTES - 1000, "near");
  s.transact(near.ops, { id: near.id });
  await until(() => s.status.state === "live", "acknowledged");
  expect(s.status).toMatchObject({ state: "live", pending: 0, detail: null });
  expect(bytes(frames.at(-1) as string)).toBe(MAX_MESSAGE_BYTES - 1000);

  const over = sized(MAX_MESSAGE_BYTES + 1, "over");
  expect(() => s.transact(over.ops, { id: over.id })).toThrow(TxTooLargeError);
  await Bun.sleep(100);
  expect(frames.length).toBe(3); // hello, sub, near: nothing else was sent
  expect(sockets).toHaveLength(1); // no `too_large` error, no close, no reconnect
  expect(s.status).toMatchObject({ state: "live", pending: 0 });
  s.stop();
});

test("a guarded outbox holds back room for the replay guard; a transaction with its own ifRev does not grow", async () => {
  const idb = new IDBFactory();
  const box = await new IndexedDbStorage("frame-limit", idb).claim(BASE, {
    setInterval: () => 0,
    clearInterval: () => {},
  });
  const t = scripted({ outbox: box });
  t.s.start();
  // A replay adds `,"ifRev":` and up to 16 digits: 25 bytes.
  expect(() => t.s.transact(sized(MAX_MESSAGE_BYTES - 24, "a").ops, { id: "a" })).toThrow(TxTooLargeError);
  t.s.transact(sized(MAX_MESSAGE_BYTES - 25, "b").ops, { id: "b" });
  expect(() => t.s.transact(sized(MAX_MESSAGE_BYTES + 1, "c", 7).ops, { id: "c", ifRev: 7 })).toThrow(TxTooLargeError);
  t.s.transact(sized(MAX_MESSAGE_BYTES, "d", 7).ops, { id: "d", ifRev: 7 });
  expect(t.s.status).toMatchObject({ state: "connecting", pending: 2 });

  t.sync();
  // Guarded replay sends one at a time, each with the revision it is sent against.
  await until(() => t.ws().txFrames().length === 1, "b replayed");
  t.ack("b");
  await until(() => t.ws().txFrames().length === 2, "d replayed");
  expect(t.ws().txs()).toMatchObject([
    { id: "b", ifRev: 0 },
    { id: "d", ifRev: 7 },
  ]);
  expect(t.ws().txFrames().map(bytes)).toEqual([MAX_MESSAGE_BYTES - 15, MAX_MESSAGE_BYTES]);
  t.ack("d");
  await until(() => t.s.status.state === "live", "live");
  t.noRetry();
  await box.close();
});

/** A durable outbox with `oversize` and two valid edits after it, as an app without the check left it. */
async function persisted(kind: "file" | "indexeddb", oversize: PendingTx) {
  const queue = [oversize, sized(MAX_MESSAGE_BYTES - 25, "large-later"), small("small-later")];
  const fill = async (box: Outbox) => {
    for (const tx of queue) box.add(tx, "e1");
    await box.flush();
  };
  if (kind === "file") {
    const storage = new FileStorage(join(scratch, "outbox"));
    await fill(await Outbox.open(storage, BASE));
    return { open: async () => Outbox.open(storage, BASE), stored: () => storage.load(BASE) };
  }
  const idb = new IDBFactory();
  const leases = { setInterval: () => 0, clearInterval: () => {} };
  const store = () => new IndexedDbStorage("frame-limit", idb);
  const first = await store().claim(BASE, leases);
  await fill(first);
  await first.close(); // the tab closed: the next claim loads what was left
  const box = await store().claim(BASE, leases);
  return { open: async () => box, stored: () => store().load(box.key) };
}

for (const kind of ["file", "indexeddb"] as const) {
  test(`${kind} outbox: an oversize edit already persisted, with later edits after it, is recovered and the rest replayed`, async () => {
    const left = await persisted(kind, sized(MAX_MESSAGE_BYTES + 400_000, "huge"));
    const box = await left.open();
    expect(box.list().map((tx) => tx.id)).toEqual(["huge", "large-later", "small-later"]);
    const rejected: string[] = [];
    const t = scripted({ outbox: box, onOversize: (id) => rejected.push(id) });
    t.s.start();
    t.sync();
    expect(rejected).toEqual(["huge"]);
    await until(() => t.recovered.length === 1, "recovery record");
    expect(t.recovered[0]).toMatchObject({ reason: "too_large", epoch: "e1", newEpoch: "e1", txs: [{ id: "huge" }] });
    expect(box.list().map((tx) => tx.id)).toEqual(["large-later", "small-later"]);
    if (kind === "file")
      expect(
        JSON.parse(readFileSync(t.recovered[0]?.location as string, "utf8")).txs.map((tx: PendingTx) => tx.id),
      ).toEqual(["huge"]);
    // The later edits go out in order (a guarded replay one ack at a time), each within the limit.
    await until(() => t.ws().txFrames().length >= 1, "the next edit replayed");
    expect(t.ws().txs()[0]).toMatchObject({ id: "large-later" });
    t.ack("large-later");
    await until(() => t.ws().txFrames().length === 2, "the last edit replayed");
    expect(
      t
        .ws()
        .txs()
        .map((m) => m.id),
    ).toEqual(["large-later", "small-later"]);
    expect(
      t
        .ws()
        .txFrames()
        .map(bytes)
        .every((n) => n <= MAX_MESSAGE_BYTES),
    ).toBe(true);
    t.ack("small-later");
    expect(t.s.status).toMatchObject({ state: "live", pending: 0 });
    expect(t.sockets).toHaveLength(1);
    t.noRetry();
    await box.flush();
    expect(ids(await left.stored())).toEqual([]); // its row is gone; only the recovery copy keeps it
    await box.close();
  });
}

test("a persisted edit that fits alone is too large once its replay guard is added: recovered, not sent", async () => {
  const left = await persisted("indexeddb", sized(MAX_MESSAGE_BYTES, "edge"));
  const t = scripted({ outbox: await left.open() });
  t.s.start();
  t.sync();
  await until(
    () => t.recovered.length === 1 && t.ws().txFrames().length === 1,
    "edge recovered, the next one replayed",
  );
  expect(t.recovered[0]?.txs.map((tx) => tx.id)).toEqual(["edge"]);
  expect(t.ws().txs()[0]).toMatchObject({ id: "large-later", ifRev: 0 });
  // Alone it is exactly at the limit; with `ifRev: 0` it is ten bytes over.
  expect(bytes(frameOf(sized(MAX_MESSAGE_BYTES, "edge")))).toBe(MAX_MESSAGE_BYTES);
  expect(bytes(frameOf(sized(MAX_MESSAGE_BYTES, "edge"), 0))).toBe(MAX_MESSAGE_BYTES + 10);
  t.ack("large-later");
  await until(() => t.ws().txFrames().length === 2, "the last edit replayed");
  t.ack("small-later");
  expect(t.s.status).toMatchObject({ state: "live", pending: 0 });
  expect(t.sockets).toHaveLength(1);
  t.noRetry();
  t.s.stop();
  await (await left.open()).close();
});

test("a failed recovery save quarantines old rows across epoch changes", async () => {
  const inner = new MemoryStorage();
  let failing = true;
  const storage: OutboxStorage = {
    load: (key) => inner.load(key),
    putTx: (key, seq, tx) => inner.putTx(key, seq, tx),
    deleteTx: (key, seq) => inner.deleteTx(key, seq),
    setEpoch: (key, epoch) => inner.setEpoch(key, epoch),
    saveRecovery: async (record) => {
      if (failing) throw new Error("disk full");
      return inner.saveRecovery(record);
    },
  };
  const first = await Outbox.open(storage, BASE);
  first.add(sized(MAX_MESSAGE_BYTES + 1, "huge"), "e1");
  first.add(small("small-later"), "e1");
  await first.flush();

  const box = await Outbox.open(storage, BASE);
  const t = scripted({ outbox: box });
  t.s.start();
  t.sync();
  await until(() => t.s.status.storageError, "the failed save is reported");
  expect(t.recovered).toEqual([]);
  expect(
    t
      .ws()
      .txs()
      .map((m) => m.id),
  ).toEqual(["small-later"]);
  t.ack("small-later");
  expect(t.s.status).toMatchObject({ state: "live", pending: 0 });
  t.noRetry();
  t.s.stop();
  box.settle("replacement");
  await expect(box.flush()).rejects.toThrow("disk full");
  expect((await storage.load(BASE))?.epoch).toBe("e1");
  expect(() => box.add(small("new"), "replacement")).toThrow("Reload");
  expect(box.storageError).toContain("disk full");
  expect(ids(await storage.load(BASE))).toEqual(["huge", "small-later"]);

  // After a reload it is still queued, and is recovered once storage takes the record.
  failing = false;
  const againBox = await Outbox.open(storage, BASE);
  const again = scripted({ outbox: againBox });
  again.s.start();
  again.sync();
  await until(() => again.recovered.length === 1, "recovered after the reload");
  expect(again.recovered[0]?.txs.map((tx) => tx.id)).toEqual(["huge"]);
  again.ack("small-later");
  expect(again.s.status).toMatchObject({ state: "live", pending: 0 });
  await againBox.flush();
  expect(ids(await storage.load(BASE))).toEqual([]);
  again.noRetry();
});

test("a stricter server limit stops retries and retains the pending edit", () => {
  const t = scripted();
  t.s.start();
  t.sync();
  t.s.transact(small("kept").ops, { id: "kept" });
  t.ws().hear({ type: "error", code: "too_large", message: "Server frame limit exceeded" });
  expect(t.s.status).toMatchObject({ state: "incompatible", pending: 1 });
  t.noRetry();
});

test("same-millisecond recovery records cannot overwrite each other", async () => {
  const storage = new FileStorage(join(scratch, "same-time"));
  const record = { key: BASE, epoch: "e1", newEpoch: "e1", savedAt: new Date().toISOString(), txs: [small("first")] };
  const first = await storage.saveRecovery(record);
  const second = await storage.saveRecovery({ ...record, txs: [small("second")] });
  expect(first).not.toBe(second);
  expect(JSON.parse(readFileSync(first, "utf8")).txs[0].id).toBe("first");
});

test("a coalesced edit captured during recovery follows older writes to the same element", async () => {
  const box = await Outbox.open(new MemoryStorage(), BASE);
  box.add(sized(MAX_MESSAGE_BYTES + 1, "huge"), "e1");
  box.add({ id: "older", ops: [{ op: "set", id: "box", fields: { x: 1 } }] }, "e1");
  const t = scripted({
    outbox: box,
    onOversize: () => {
      t.s.transact([{ op: "set", id: "box", fields: { x: 2 } }], { id: "newer" });
    },
  });
  t.s.start();
  t.sync();
  expect(
    t
      .ws()
      .txs()
      .map((tx) => tx.id),
  ).toEqual(["older", "newer"]);
  t.s.stop();
  await box.flush();
});
