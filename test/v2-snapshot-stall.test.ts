// A snapshot is one captured revision that stays in memory until its reader has taken every part (src/sidecar/v2.ts).
// A reader that stops taking parts must not hold it: after STALLED_SNAPSHOT_PINGS without a frame written, a drain
// or a smaller socket buffer, the session closes with 4429 and the revision is released, while everyone else keeps
// receiving revisions in order. A slow reader that keeps moving finishes; a drain that moves nothing keeps nothing.
// The first tests speak for the socket to pin the ping count; the last ones use a real socket that reads only
// when the test says so.

import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_MESSAGE_BYTES, type ServerMessage } from "../src/protocol/index.ts";
import type { SocketData } from "../src/sidecar/http.ts";
import { STALLED_SNAPSHOT_PINGS, V2Server, type V2Socket } from "../src/sidecar/v2.ts";
import { boardRequest, rect, startEngine, until } from "./support/v2-engine.ts";

type Msg = ServerMessage & Record<string, unknown>;
type Snapshot = Extract<ServerMessage, { type: "snapshot" }>;

const engine = startEngine();
const { boards, origin } = engine;
/** Fast enough to keep the file quick; `until` polls every 5 ms, so every ping is seen. */
const PING = 20;
const v2 = new V2Server(boards, { version: "test", instance: "test" }, () => {}, { pingIntervalMs: PING });
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});
afterAll(engine.stop);

const last = (inbox: Msg[], type: Msg["type"]) => inbox.findLastIndex((m) => m.type === type);
const snapshots = (inbox: Msg[]) => inbox.filter((m) => m.type === "snapshot") as Snapshot[];
/** The pings queued behind the snapshot: the watchdog's runs while it was in flight. */
const queuedPings = (inbox: Msg[]) => inbox.slice(last(inbox, "snapshot") + 1).filter((m) => m.type === "ping").length;
const rects = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({ op: "create", element: rect(`r${from + i}`, i) }));
/** Elements with random text, so that a snapshot on the wire is about `count` × `bytes` and does not compress. */
const bulk = (count: number, bytes: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({
    op: "create",
    element: {
      ...rect(`r${from + i}`, i),
      customData: { note: Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64") },
    },
  }));

/** A v2 socket the test speaks for: `buffered` is what Bun would report; `stalled` frames are taken but never drained. */
function reader(id: string, buffered: () => number, stalled: () => boolean) {
  const inbox: Msg[] = [];
  const codes: number[] = [];
  let reads = 0;
  const ws: V2Socket = {
    send: (wire) => {
      inbox.push(JSON.parse(wire));
      return stalled() ? -1 : wire.length;
    },
    getBufferedAmount: () => {
      reads++;
      return buffered();
    },
    close: (code) => void codes.push(code ?? 0),
  };
  v2.open(ws);
  cleanup.push(() => v2.close(ws));
  const send = (m: object) => v2.message(ws, JSON.stringify(m));
  return {
    id,
    inbox,
    codes,
    ws,
    reads: () => reads,
    hello: () => send({ type: "hello", protocol: 2, client: { id, kind: "web" } }),
    sub: (board: string, create = false) => send({ type: "sub", board, create }),
  };
}

/** Reads whatever the engine offers, as soon as it offers it. */
const prompt = (id: string) =>
  reader(
    id,
    () => 0,
    () => false,
  );

/** Takes the first snapshot part, then nothing: no drain, a socket buffer that never shrinks. */
const stalled = (id: string) => {
  const r = reader(
    id,
    () => 1 << 20,
    () => r.inbox.some((m) => m.type === "snapshot"),
  );
  return r;
};

/** Heap bytes after full collections, a macrotask apart: a stale stack slot keeps objects for one more round. */
async function heap(): Promise<number> {
  for (let i = 0; i < 2; i++) {
    Bun.gc(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  Bun.gc(true);
  return process.memoryUsage().heapUsed;
}

async function createBoard(board: string) {
  expect((await fetch(`${origin}/v2/boards/${board}`, { method: "POST" })).status).toBe(201);
}

test("a snapshot nobody drains closes 4429 after four silent pings; a stalled reader at each of three revisions lets go", async () => {
  const board = "stall-revisions";
  const writer = prompt("stall-writer");
  await writer.hello();
  await writer.sub(board, true);
  const healthy = prompt("stall-healthy");
  await healthy.hello();
  await healthy.sub(board);

  // Each stalled reader captures the revision of its own sub; the board then moves on without it.
  const stuck = [stalled("stall-1"), stalled("stall-2"), stalled("stall-3")];
  const subs: Promise<void>[] = [];
  for (const [i, r] of stuck.entries()) {
    await r.hello();
    subs.push(r.sub(board));
    expect(
      (await boardRequest(origin, board, "tx", { id: `rev-${i}`, ops: [{ op: "create", element: rect(`m${i}`, i) }] }))
        .status,
    ).toBe(200);
  }
  for (const r of stuck) {
    await until(() => r.codes.length > 0, `${r.id} closed`);
    expect(r.codes).toEqual([4429]);
    // One buffer read for the welcome, one when the snapshot starts, then a ping each: the first saw part 1 go
    // out, the next four saw nothing at all.
    expect(r.reads()).toBe(2 + 1 + STALLED_SNAPSHOT_PINGS);
    expect(snapshots(r.inbox).map((s) => s.part)).toEqual([1]);
  }
  await Promise.all(subs); // v2Subscribe returned: each capture lost its last reader.
  expect(
    boards
      .sessions(board)
      .map((c) => c.id)
      .sort(),
  ).toEqual(["stall-healthy", "stall-writer"]);
  expect(stuck.map((r) => snapshots(r.inbox)[0]?.rev)).toEqual([0, 1, 2]);

  // Everyone else saw each revision once, in order, and a late reader gets the current one in full.
  expect(healthy.inbox.filter((m) => m.type === "delta").map((m) => m.rev)).toEqual([1, 2, 3]);
  const late = prompt("stall-late");
  await late.hello();
  await late.sub(board);
  expect(snapshots(late.inbox)[0]).toMatchObject({
    parts: 1,
    rev: 3,
    elements: [{ id: "m0" }, { id: "m1" }, { id: "m2" }],
  });
});

test("a slow reader that keeps moving finishes its snapshot; drain signals that move nothing do not keep one", async () => {
  const board = "stall-slow";
  const writer = prompt("slow-writer");
  await writer.hello();
  await writer.sub(board, true);
  await boardRequest(origin, board, "tx", { id: "seed", ops: rects(1001) });

  // The socket buffer shrinks a little all the time; each drain lets one more part out.
  let trickling = true;
  const trickle = reader(
    "slow-trickle",
    () => Math.max(0, (1 << 20) - trickle.reads()),
    () => trickle.inbox.some((m) => m.type === "snapshot") && trickling,
  );
  await trickle.hello();
  const trickled = trickle.sub(board);
  await until(() => trickle.inbox.length === 2, "part 1");
  // A buffer over one frame that never shrinks: every drain leaves it there, so nothing is ever written.
  const signal = reader(
    "slow-signal",
    () => MAX_MESSAGE_BYTES,
    () => true,
  );
  await signal.hello();
  const signalling = signal.sub(board);

  // Longer than the watchdog lets a silent snapshot live. The shrinking buffer keeps the trickle reader going;
  // the other gets a drain after every ping and must still be let go.
  const start = trickle.reads();
  let drains = 0;
  for (let i = 1; i <= STALLED_SNAPSHOT_PINGS + 2; i++) {
    // trickle: one read per ping; signal: its baseline, one read per ping and one per drain so far.
    await until(
      () => trickle.reads() >= start + i && (signal.codes.length > 0 || signal.reads() >= 1 + i + drains),
      `ping ${i}`,
    );
    if (signal.codes.length === 0) {
      v2.drain(signal.ws);
      drains++;
    }
  }
  await signalling; // v2Subscribe returned: the capture lost its reader.
  expect(signal.codes).toEqual([4429]);
  expect(signal.reads()).toBe(1 + STALLED_SNAPSHOT_PINGS + (STALLED_SNAPSHOT_PINGS - 1));
  expect(snapshots(signal.inbox)).toEqual([]);

  v2.drain(trickle.ws);
  v2.drain(trickle.ws);
  trickling = false;
  v2.drain(trickle.ws);
  await trickled;
  expect(trickle.codes).toEqual([]);
  expect(snapshots(trickle.inbox).map((s) => s.part)).toEqual([1, 2, 3]);
  expect(queuedPings(trickle.inbox)).toBeGreaterThanOrEqual(STALLED_SNAPSHOT_PINGS);
});

test("a stalled reader's captured revision leaves the heap once it is closed", async () => {
  const board = "stall-heap";
  await createBoard(board);
  for (let i = 0; i < 12; i++)
    expect((await boardRequest(origin, board, "tx", { id: `seed-${i}`, ops: rects(2000, i * 2000) })).status).toBe(200);
  const idle = await heap();
  const r = stalled("heap-stalled");
  await r.hello();
  const sub = r.sub(board);
  await until(() => r.inbox.length === 2, "part 1");
  const pinned = await heap();
  await until(() => r.codes.length > 0, "closed");
  await sub;
  const released = await heap();
  console.log(
    `captured revision (24,000 rectangles): idle ${(idle / 1e6).toFixed(1)} MB, stalled ${(pinned / 1e6).toFixed(1)} MB, closed ${(released / 1e6).toFixed(1)} MB`,
  );
  expect(pinned - idle).toBeGreaterThan(4e6);
  expect(pinned - released).toBeGreaterThan(4e6);
});

/** A server on a throwaway domain socket for clients that read only when told. Bun's signals for a socket are real
 * here; only the reading is scripted. A domain socket's kernel buffers stay far below a snapshot's size without any
 * network setting. */
function localServer() {
  const dir = mkdtempSync(join(tmpdir(), "v2-stall-"));
  const server = Bun.serve<SocketData>({
    unix: join(dir, "v2.sock"),
    fetch: (req, s) => {
      if (s.upgrade(req, { data: { v2: true } })) return;
      return new Response("WebSocket only", { status: 426 });
    },
    websocket: {
      open: (ws) => v2.open(ws),
      message: (ws, d) => void v2.message(ws, typeof d === "string" ? d : new Uint8Array(d)),
      drain: (ws) => v2.drain(ws),
      close: (ws) => v2.close(ws),
    },
  });
  cleanup.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, "v2.sock");
}

/** One server-to-client frame (never masked) off the front of `buffer`, once it has all arrived. */
function takeFrame(buffer: Buffer) {
  if (buffer.length < 2) return;
  const mark = buffer.readUInt8(1) & 0x7f;
  // A length below 126 is inline; 126 and 127 announce two and eight more bytes.
  let offset = 2;
  if (mark === 126) offset = 4;
  else if (mark === 127) offset = 10;
  if (buffer.length < offset) return;
  let length = mark;
  if (mark === 126) length = buffer.readUInt16BE(2);
  else if (mark === 127) length = Number(buffer.readBigUInt64BE(2));
  if (buffer.length < offset + length) return;
  return {
    fin: (buffer.readUInt8(0) & 0x80) !== 0,
    opcode: buffer.readUInt8(0) & 0x0f,
    payload: buffer.subarray(offset, offset + length),
    rest: buffer.subarray(offset + length),
  };
}

/** Messages out of a server's uncompressed byte stream: text frames (perhaps fragmented) and the close. */
function decoder() {
  const inbox: Msg[] = [];
  let buffer: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let close: { code: number; reason: string } | undefined;
  return {
    inbox,
    close: () => close,
    feed(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk]);
      for (let f = takeFrame(buffer); f; f = takeFrame(buffer)) {
        buffer = f.rest;
        if (f.opcode === 1 || f.opcode === 0) {
          fragments.push(f.payload);
          if (f.fin) {
            inbox.push(JSON.parse(Buffer.concat(fragments).toString()));
            fragments = [];
          }
        } else if (f.opcode === 8)
          close = { code: f.payload.readUInt16BE(0), reason: f.payload.subarray(2).toString() };
      }
    },
  };
}

/** A masked text frame, as a client sends. */
function clientFrame(text: string) {
  const p = Buffer.from(text);
  const mask = Buffer.from(crypto.getRandomValues(new Uint8Array(4)));
  const length = Buffer.alloc(2);
  length.writeUInt16BE(p.length);
  return Buffer.concat([
    Buffer.from([0x81, 0x80 | Math.min(p.length, 126)]),
    p.length < 126 ? Buffer.alloc(0) : length,
    mask,
    Buffer.from(p.map((b, i) => b ^ mask.readUInt8(i & 3))),
  ]);
}

/** A WebSocket client without a runtime reading on its behalf: `pause` leaves everything past the kernel unread,
 * `{bytes, wait}` reads that much and then waits. Uncompressed, so the wire is the JSON. */
function rawReader(path: string, pace: "pause" | { bytes: number; wait: number }) {
  const sock = createConnection(path);
  const { inbox, close, feed } = decoder();
  const outbox: Buffer[] = [];
  const budget = pace === "pause" ? Infinity : pace.bytes;
  const wait = pace === "pause" ? 0 : pace.wait;
  let status: string | undefined;
  let paused = pace === "pause";
  let sincePause = 0;
  let ended = false;
  sock.on("data", (d: Buffer) => {
    if (status === undefined) {
      status = d.subarray(0, d.indexOf("\r\n")).toString();
      feed(d.subarray(d.indexOf("\r\n\r\n") + 4));
      if (status.endsWith("101 Switching Protocols")) for (const wire of outbox.splice(0)) sock.write(wire);
    } else {
      feed(d);
      sincePause += d.length;
    }
    if (paused || sincePause >= budget) {
      sincePause = 0;
      sock.pause();
      if (!paused) setTimeout(() => sock.resume(), wait);
    }
  });
  sock.on("end", () => {
    ended = true;
  });
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  sock.on("connect", () =>
    sock.write(
      `GET /v2 HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    ),
  );
  cleanup.push(() => sock.destroy());
  return {
    inbox,
    // Nothing goes out before the handshake has been answered, whatever the test asked for first.
    send: (m: object) => {
      const wire = clientFrame(JSON.stringify(m));
      if (status === undefined) outbox.push(wire);
      else sock.write(wire);
    },
    status: () => status,
    resume: () => {
      paused = false;
      sock.resume();
    },
    closed: close,
    ended: () => ended,
  };
}

/** A session on the engine's real /v2 socket. */
async function client(id: string) {
  const ws = new WebSocket(engine.url);
  const inbox: Msg[] = [];
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  cleanup.push(() => ws.close());
  await until(() => ws.readyState === WebSocket.OPEN, "open");
  const send = (m: object) => ws.send(JSON.stringify(m));
  send({ type: "hello", protocol: 2, client: { id, kind: "web" } });
  await until(() => inbox.some((m) => m.type === "welcome"), "welcome");
  const subscribe = async (board: string) => {
    send({ type: "sub", board });
    const first = await until(() => snapshots(inbox)[0], "snapshot");
    await until(() => snapshots(inbox).length === first.parts, "parts");
    return first;
  };
  return { inbox, send, subscribe };
}

test("a real socket that stops reading is closed 4429 mid-snapshot while the others keep their order", async () => {
  const path = localServer();
  const board = "stall-local";
  await createBoard(board);
  for (let i = 0; i < 3; i++)
    expect((await boardRequest(origin, board, "tx", { id: `seed-${i}`, ops: bulk(500, 3000, i * 500) })).status).toBe(
      200,
    );
  const healthy = await client("local-healthy");
  const at = await healthy.subscribe(board);
  const paused = rawReader(path, "pause");
  paused.send({ type: "hello", protocol: 2, client: { id: "local-paused", kind: "web" } });
  paused.send({ type: "sub", board });
  await until(() => paused.status(), "handshake");
  expect(paused.status()).toBe("HTTP/1.1 101 Switching Protocols");
  await until(() => boards.sessions(board).some((c) => c.id === "local-paused"), "subscribed");
  for (let i = 1; i <= 2; i++)
    expect(
      (await boardRequest(origin, board, "tx", { id: `rev-${i}`, ops: [{ op: "create", element: rect(`m${i}`, i) }] }))
        .status,
    ).toBe(200);

  await until(() => !boards.sessions(board).some((c) => c.id === "local-paused"), "closed");
  paused.resume();
  await until(() => paused.ended(), "connection ended");
  // It got a prefix of its snapshot at one revision, nothing newer, then the close.
  const parts = snapshots(paused.inbox);
  expect(parts.length).toBeGreaterThan(0);
  expect(parts.map((s) => s.part)).toEqual(parts.map((_, i) => i + 1));
  expect(new Set(parts.map((s) => s.rev))).toEqual(new Set([at.rev]));
  expect(paused.inbox.some((m) => m.type === "delta")).toBe(false);
  expect(paused.closed()).toEqual({ code: 4429, reason: "backpressure" });

  await until(() => healthy.inbox.filter((m) => m.type === "delta").length === 2, "healthy deltas");
  expect(healthy.inbox.filter((m) => m.type === "delta").map((m) => [m.from, m.rev])).toEqual([
    [at.rev, at.rev + 1],
    [at.rev + 1, at.rev + 2],
  ]);
  expect((await (await client("local-late")).subscribe(board)).rev).toBe(at.rev + 2);
});

test("a real socket that trickles takes its whole snapshot, then the pings queued behind it, and stays connected", async () => {
  const path = localServer();
  const board = "trickle-local";
  await createBoard(board);
  for (let i = 0; i < 3; i++)
    expect((await boardRequest(origin, board, "tx", { id: `seed-${i}`, ops: bulk(500, 3000, i * 500) })).status).toBe(
      200,
    );
  const slow = rawReader(path, { bytes: 128 * 1024, wait: 4 });
  slow.send({ type: "hello", protocol: 2, client: { id: "local-trickle", kind: "web" } });
  slow.send({ type: "sub", board });
  const whole = () => {
    const parts = snapshots(slow.inbox);
    return parts.length && parts.length === parts[0]?.parts && queuedPings(slow.inbox) >= STALLED_SNAPSHOT_PINGS;
  };
  await until(whole, "snapshot and the pings queued behind it");
  expect(slow.status()).toBe("HTTP/1.1 101 Switching Protocols");
  expect(slow.closed()).toBeUndefined();
  expect(slow.ended()).toBe(false);
  expect(boards.sessions(board).some((c) => c.id === "local-trickle")).toBe(true);
  const parts = snapshots(slow.inbox);
  expect(parts.map((s) => s.part)).toEqual([1, 2, 3]);
  expect(new Set(parts.map((s) => s.rev)).size).toBe(1);
  // The session is still usable: a ping is answered.
  slow.send({ type: "ping", t: 7 });
  expect(await until(() => slow.inbox.find((m) => m.type === "pong"), "pong")).toMatchObject({ t: 7 });
});
