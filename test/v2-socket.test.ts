// The v2 socket endpoint (src/sidecar/v2.ts on /v2, docs/PROTOCOL-v2.md): handshake and its errors, chunked
// snapshots, tx answered by ack while everyone else gets a delta, v1 and v2 seeing each other's changes, and the
// ordering guarantee (acks and deltas arrive in revision order, one revision per message) under concurrent writers.
import { afterAll, expect, test } from "bun:test";
import { prepareElements } from "../src/board/editor-scene.ts";
import { handle } from "../src/board/http.ts";
import { parseServerFrame, type ServerMessage as V1Message } from "../src/canvas/protocol.ts";
import { type CanonicalElement, MAX_MESSAGE_BYTES, type ServerMessage } from "../src/protocol/index.ts";
import { Registry, type Viewer } from "../src/sidecar/boards.ts";
import { V2Server } from "../src/sidecar/v2.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const { boards, url, stop } = startEngine();
afterAll(stop);

type Msg = ServerMessage & Record<string, unknown>;
async function connect() {
  const ws = new WebSocket(url);
  const inbox: Msg[] = [];
  let closed: number | null = null;
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => {
    closed = e.code;
  };
  await until(() => ws.readyState === WebSocket.OPEN, "open");
  const send = (m: unknown) => ws.send(typeof m === "string" ? m : JSON.stringify(m));
  const next = (pred: (m: Msg) => boolean, what: string) => until(() => inbox.find(pred), what);
  return { ws, inbox, send, next, closed: () => closed };
}
type Client = Awaited<ReturnType<typeof connect>>;

async function session(id: string, kind = "web") {
  const c = await connect();
  c.send({ type: "hello", protocol: 2, client: { id, kind, name: id } });
  await c.next((m) => m.type === "welcome", "welcome");
  return c;
}

async function subscribe(c: Client, board: string) {
  c.send({ type: "sub", create: true, board });
  const first = await c.next((m) => m.type === "snapshot" && m.board === board, "snapshot");
  await until(() => c.inbox.filter((m) => m.type === "snapshot" && m.board === board).length === first.parts, "parts");
  return first as Extract<ServerMessage, { type: "snapshot" }>;
}

const call = (method: string, path: string, body?: unknown) =>
  handle(
    boards,
    new Request(`http://127.0.0.1${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );

test("hello is answered with welcome; protocol and ordering errors close the socket", async () => {
  const c = await connect();
  c.send({ type: "hello", protocol: 2, client: { id: "w1", kind: "web" }, caps: ["paints", "made-up"] });
  const welcome = await c.next((m) => m.type === "welcome", "welcome");
  expect(welcome).toMatchObject({ protocol: 2, server: { version: "test", instance: "instance-1" }, role: "owner" });
  expect(welcome.caps).toEqual([]);
  c.send({ type: "ping", t: 7 });
  expect(await c.next((m) => m.type === "pong", "pong")).toMatchObject({ t: 7 });
  c.send({ type: "hello", protocol: 2, client: { id: "w1", kind: "web" } });
  expect(await c.next((m) => m.type === "error", "second hello")).toMatchObject({ code: "hello_required" });
  await until(() => c.closed(), "closed");

  const cases: [unknown, string, Record<string, unknown>][] = [
    [{ type: "sub", create: true, board: "b" }, "hello_required", {}],
    [{ type: "hello", protocol: 3, client: { id: "x", kind: "web" } }, "protocol_unsupported", { min: 2, max: 2 }],
    ["{not json", "bad_message", {}],
  ];
  for (const [first, code, extra] of cases) {
    const d = await connect();
    d.send(first);
    expect(await d.next((m) => m.type === "error", code)).toMatchObject({ code, ...extra });
    expect(await until(() => d.closed(), "closed")).toBeGreaterThanOrEqual(4000);
  }
  const t = await session("t1");
  t.send({ type: "tx", board: "nosub", id: "x", ops: [{ op: "delete", ids: ["a"] }] });
  expect(await t.next((m) => m.type === "error", "not subscribed")).toMatchObject({
    code: "not_subscribed",
    board: "nosub",
  });
  const b = await session("t2");
  b.send({ type: "sub", create: true, board: "remote/thing" });
  expect(await b.next((m) => m.type === "error", "bad board id")).toMatchObject({ code: "bad_message" });
});

test("a large board arrives as an ordered, chunked snapshot of at most 500 elements per part", async () => {
  const a = await session("bulk-writer");
  await subscribe(a, "big");
  const ops = Array.from({ length: 1001 }, (_, i) => ({ op: "create", element: rect(`r${i}`, i) }));
  a.send({ type: "tx", board: "big", id: "bulk", ops });
  const ack = await a.next((m) => m.type === "ack" && m.id === "bulk", "bulk ack");
  const c = await session("late");
  const first = await subscribe(c, "big");
  const parts = c.inbox.filter((m) => m.type === "snapshot") as Extract<ServerMessage, { type: "snapshot" }>[];
  expect(parts.map((p) => [p.part, p.parts, p.elements.length])).toEqual([
    [1, 3, 500],
    [2, 3, 500],
    [3, 3, 1],
  ]);
  expect(new Set(parts.map((p) => `${p.epoch}@${p.rev}`))).toEqual(new Set([`${first.epoch}@${ack.rev}`]));
  const indices = parts.flatMap((p) => p.elements.map((e) => e.index as string));
  expect(indices).toEqual([...indices].sort());
});

test("the sender gets an ack, everyone else a delta; v1 and v2 see each other's changes", async () => {
  const a = await session("editor-a");
  const b = await session("editor-b");
  const snap = await subscribe(a, "mixed");
  await subscribe(b, "mixed");
  const v1: V1Message[] = [];
  const viewer: Viewer = { send: (d) => v1.push(parseServerFrame(d)?.msg as V1Message), paints: false };
  await boards.subscribe(viewer, "mixed");

  a.send({ type: "tx", board: "mixed", id: "t-create", ops: [{ op: "create", element: rect("shape", 10) }] });
  const ack = await a.next((m) => m.type === "ack" && m.id === "t-create", "ack");
  expect(ack).toMatchObject({ rev: snap.rev + 1, results: [{ status: "ok", id: "shape" }] });
  const delta = await b.next((m) => m.type === "delta", "delta");
  expect(delta).toMatchObject({
    rev: snap.rev + 1,
    from: snap.rev,
    tx: { id: "t-create", client: "editor-a", actor: { kind: "human", name: "editor-a" } },
  });
  expect(a.inbox.some((m) => m.type === "delta")).toBe(false);
  // The v1 side: the mod/viewer gets a patch and REST reads the element.
  await until(() => v1.find((m) => m.type === "patch" && m.upsert.some((e) => e.id === "shape")), "v1 patch");
  const rest = (await (await call("GET", "/b/mixed/api/elements/shape")).json()) as { element: { x: number } };
  expect(rest.element.x).toBe(10);

  // A v1 edit reaches both v2 sessions as one delta from the engine.
  expect((await call("PUT", "/b/mixed/api/elements/shape", { x: 99 })).status).toBe(200);
  const fromV1 = await a.next(
    (m) => m.type === "delta" && (m.elements as CanonicalElement[]).some((e) => e.x === 99),
    "v1 delta",
  );
  expect(fromV1).toMatchObject({ tx: { client: "rest", actor: { kind: "agent" } } });
  await b.next((m) => m.type === "delta" && m.rev === fromV1.rev, "v1 delta at b");

  // Nacks: a stale ifRev, too many ops, an invalid op. Nothing applied, no delta.
  const before = boards.get("mixed").rev;
  a.send({ type: "tx", board: "mixed", id: "t-stale", ifRev: 0, ops: [{ op: "delete", ids: ["shape"] }] });
  expect(await a.next((m) => m.type === "nack" && m.id === "t-stale", "stale")).toMatchObject({
    code: "precondition_failed",
    retryable: false,
    rev: before,
  });
  a.send({ type: "tx", board: "mixed", id: "t-big", ops: Array(2001).fill({ op: "delete", ids: ["shape"] }) });
  expect(await a.next((m) => m.type === "nack" && m.id === "t-big", "too many")).toMatchObject({ code: "too_large" });
  a.send({ type: "tx", board: "mixed", id: "t-bad", ops: [{ op: "set", id: "shape", fields: { version: 5 } }] });
  expect(await a.next((m) => m.type === "nack" && m.id === "t-bad", "invalid")).toMatchObject({ code: "invalid" });
  expect(boards.get("mixed").rev).toBe(before);
  // The socket is still usable after nacks.
  a.send({ type: "tx", board: "mixed", id: "t-del", ops: [{ op: "delete", ids: ["shape"] }] });
  expect(await a.next((m) => m.type === "ack" && m.id === "t-del", "delete ack")).toMatchObject({ rev: before + 1 });
  const tomb = await b.next((m) => m.type === "delta" && m.rev === before + 1, "tombstone delta");
  expect((tomb.elements as CanonicalElement[])[0]).toMatchObject({ id: "shape", isDeleted: true });
  expect((await call("GET", "/b/mixed/api/elements/shape")).status).toBe(404);
});

test("acks and deltas arrive in revision order, one revision per message, under concurrent writers", async () => {
  const a = await session("order-a");
  const b = await session("order-b");
  const snapA = await subscribe(a, "order");
  const snapB = await subscribe(b, "order");
  expect(snapB.rev).toBe(snapA.rev);
  const n = 25;
  const sends: Promise<unknown>[] = [];
  for (let i = 0; i < n; i++) {
    a.send({ type: "tx", board: "order", id: `a${i}`, ops: [{ op: "create", element: rect(`a${i}`, i) }] });
    b.send({ type: "tx", board: "order", id: `b${i}`, ops: [{ op: "create", element: rect(`b${i}`, i) }] });
    if (i % 5 === 0)
      sends.push(call("POST", "/b/order/api/elements", { id: `rest${i}`, type: "ellipse", x: i, y: 50 }));
  }
  await Promise.all(sends);
  await boards.get("order").settled();
  const final = () => boards.get("order").rev;
  for (const c of [a, b])
    await until(() => {
      const last = c.inbox.filter((m) => m.type === "ack" || m.type === "delta").at(-1);
      return last && last.rev === final();
    }, "caught up");
  for (const [c, snap, own] of [
    [a, snapA, "a"],
    [b, snapB, "b"],
  ] as const) {
    let rev = snap.rev;
    for (const m of c.inbox) {
      if (m.board !== "order" || (m.type !== "ack" && m.type !== "delta")) continue;
      const from = m.type === "delta" ? (m.from as number) : (m.rev as number) - 1;
      expect(from).toBe(rev);
      rev = m.rev as number;
    }
    expect(rev).toBe(final());
    const acks = c.inbox.filter((m) => m.type === "ack" && m.board === "order").map((m) => m.id);
    expect(acks).toEqual(Array.from({ length: n }, (_, i) => `${own}${i}`));
  }
  // Every transaction is seen exactly once by each session (as its ack or as a delta).
  const seenBy = (c: Client) =>
    c.inbox.filter((m) => m.board === "order" && (m.type === "ack" || m.type === "delta")).length;
  expect(seenBy(a)).toBe(final() - snapA.rev);
  expect(seenBy(b)).toBe(final() - snapB.rev);
});

test("a board whose saved scene cannot be loaded is invalid_board, and the file is left alone", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { BoardSaver } = await import("../src/sidecar/save.ts");
  const dir = mkdtempSync(join(tmpdir(), "v2-damaged-"));
  const damaged = JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [],
    herdrDraw: { rawElements: [{}, {}] },
  });
  writeFileSync(join(dir, "damaged.excalidraw"), damaged);
  const legacy = new Registry(
    (raw) => prepareElements(raw),
    () => {},
    undefined,
    new BoardSaver(dir),
  );
  const server2 = new V2Server(legacy, { version: "test", instance: "i2" });
  const sent: Msg[] = [];
  let closedWith = 0;
  const ws = {
    send: (d: string) => (sent.push(JSON.parse(d)), d.length),
    close: (code?: number) => {
      closedWith = code ?? 0;
    },
  };
  server2.open(ws);
  await server2.message(ws, JSON.stringify({ type: "hello", protocol: 2, client: { id: "x", kind: "web" } }));
  await server2.message(ws, JSON.stringify({ type: "sub", create: true, board: "damaged" }));
  expect(sent.at(-1)).toMatchObject({ type: "error", code: "invalid_board", board: "damaged" });
  expect(closedWith).toBe(4404);
  expect(readFileSync(join(dir, "damaged.excalidraw"), "utf8")).toBe(damaged);
  server2.close(ws);
});

test("a field removal (set with unset) travels over the socket: the ack and the others' delta lack the field", async () => {
  const a = await session("rm-a");
  const b = await session("rm-b");
  await subscribe(a, "removal");
  await subscribe(b, "removal");
  a.send({
    type: "tx",
    board: "removal",
    id: "rm-1",
    ops: [{ op: "create", element: { ...rect("r"), customData: { note: "x" } } }],
  });
  await a.next((m) => m.type === "ack" && m.id === "rm-1", "create ack");
  a.send({
    type: "tx",
    board: "removal",
    id: "rm-2",
    ops: [{ op: "set", id: "r", fields: {}, unset: ["customData"] }],
  });
  const ack = await a.next((m) => m.type === "ack" && m.id === "rm-2", "unset ack");
  expect((ack.elements as CanonicalElement[])[0]).not.toHaveProperty("customData");
  const delta = await b.next((m) => m.type === "delta" && (m.tx as { id: string } | null)?.id === "rm-2", "delta");
  expect((delta.elements as CanonicalElement[])[0]).not.toHaveProperty("customData");
  // A removal of a protected field is refused with a nack.
  a.send({ type: "tx", board: "removal", id: "rm-3", ops: [{ op: "set", id: "r", fields: {}, unset: ["id"] }] });
  expect(await a.next((m) => m.type === "nack" && m.id === "rm-3", "nack")).toMatchObject({ code: "invalid" });
  a.ws.close();
  b.ws.close();
});

test("presence goes only to opted-in peers and leaves no revision or stale cursor", async () => {
  const a = await connect(),
    b = await connect(),
    quiet = await session("quiet");
  try {
    for (const c of [a, b])
      c.send({ type: "hello", protocol: 2, client: { id: "same-install", kind: "web" }, caps: ["presence"] });
    const first = await subscribe(a, "team");
    await subscribe(b, "team");
    await subscribe(quiet, "team");
    a.send({
      type: "presence",
      board: "team",
      cursor: { x: 3, y: 4 },
      selection: ["box"],
      session: "spoof",
      left: true,
    });
    const event = await b.next((m) => m.type === "presence", "cursor");
    expect(event).toMatchObject({ cursor: { x: 3, y: 4 }, selection: ["box"], left: false });
    expect(event.session).not.toBe("spoof");
    a.ws.close();
    expect(await b.next((m) => m.type === "presence" && !!m.left, "left")).toMatchObject({ session: event.session });
    expect(quiet.inbox.some((m) => m.type === "presence")).toBe(false);
    expect(a.inbox.some((m) => m.type === "presence")).toBe(false);
    const late = await session("late");
    try {
      expect((await subscribe(late, "team")).rev).toBe(first.rev);
    } finally {
      late.ws.close();
    }
  } finally {
    for (const c of [a, b, quiet]) c.ws.close();
  }
});

test("a dropped socket send closes once without recursively sending errors", async () => {
  const server = new V2Server(boards, { version: "test", instance: "test" });
  const codes: number[] = [];
  let calls = 0;
  const ws = {
    send: () => {
      calls++;
      return 0;
    },
    close: (code?: number) => codes.push(code ?? 0),
  };
  server.open(ws);
  try {
    await server.message(ws, JSON.stringify({ type: "hello", protocol: 2, client: { id: "slow", kind: "web" } }));
    expect(codes).toEqual([4429]);
    expect(calls).toBe(1);
  } finally {
    server.close(ws);
  }
});

test("a slow v2 socket drains in order and discards the pending backlog when closed", async () => {
  const server = new V2Server(boards, { version: "test", instance: "test" });
  const inbox: Msg[] = [];
  const codes: number[] = [];
  let blocked = true;
  let buffered = MAX_MESSAGE_BYTES + 1;
  const ws = {
    send: (wire: string) => {
      inbox.push(JSON.parse(wire));
      return blocked ? -1 : wire.length;
    },
    getBufferedAmount: () => buffered,
    close: (code?: number) => codes.push(code ?? 0),
  };
  const ping = (t: number) => server.message(ws, JSON.stringify({ type: "ping", t }));
  server.open(ws);
  try {
    await server.message(ws, JSON.stringify({ type: "hello", protocol: 2, client: { id: "slow-drain", kind: "web" } }));
    await ping(1);
    await ping(2);
    expect(inbox.map((m) => m.type)).toEqual(["welcome"]);
    server.drain(ws); // A partial drain leaves too much in Bun's send buffer.
    expect(inbox.map((m) => m.type)).toEqual(["welcome"]);
    buffered = 0;
    server.drain(ws); // Pong 1 is accepted with backpressure again.
    expect(inbox.slice(1).map((m) => m.t)).toEqual([1]);
    await ping(3);
    blocked = false;
    server.drain(ws);
    expect(inbox.slice(1).map((m) => m.t)).toEqual([1, 2, 3]);

    blocked = true;
    await ping(4);
    for (let i = 0; i < 2049; i++) await ping(5 + i);
    expect(codes).toEqual([4429]);
    server.drain(ws);
    expect(inbox.slice(1).map((m) => m.t)).toEqual([1, 2, 3, 4]);
  } finally {
    server.close(ws);
  }
});

test("snapshot parts are produced on drain at one revision and precede live deltas and acks", async () => {
  const board = "snapshot-drain";
  const writer = await session("snapshot-writer");
  const server = new V2Server(boards, { version: "test", instance: "test" });
  const inbox: Msg[] = [];
  const codes: number[] = [];
  let sentBytes = 0;
  let blocked = false;
  const ws = {
    send(wire: string) {
      const msg = JSON.parse(wire) as Msg;
      inbox.push(msg);
      if (msg.type === "snapshot") sentBytes += Buffer.byteLength(wire);
      return blocked ? -1 : wire.length;
    },
    close: (code?: number) => codes.push(code ?? 0),
  };
  const send = (m: object) => server.message(ws, JSON.stringify(m));
  const subs = () =>
    boards
      .status()
      .find((b) => b.id === board)
      ?.sessions.some((s) => s.client === "snapshot-reader");
  server.open(ws);
  try {
    await subscribe(writer, board);
    writer.send({
      type: "tx",
      board,
      id: "seed",
      ops: Array.from({ length: 1001 }, (_, i) => ({ op: "create", element: rect(`r${i}`, i) })),
    });
    const seed = await writer.next((m) => m.type === "ack" && m.id === "seed", "seed ack");
    const before = boards.metrics.snapshotBytes;
    await send({ type: "hello", protocol: 2, client: { id: "snapshot-reader", kind: "web" } });
    blocked = true;
    await send({ type: "ping", t: 1 });
    await send({ type: "ping", t: 2 });
    const sub = send({ type: "sub", board });
    await until(subs, "snapshot registered");
    expect(boards.metrics.snapshotBytes).toBe(before);
    server.drain(ws);
    expect(inbox.map((m) => m.t)).toEqual([undefined, 1, 2]);
    server.drain(ws);
    expect(inbox.at(-1)).toMatchObject({ type: "snapshot", part: 1, parts: 3, rev: seed.rev });
    expect(boards.metrics.snapshotBytes - before).toBe(sentBytes);

    const tx = send({ type: "tx", board, id: "local", ops: [{ op: "create", element: rect("local") }] });
    writer.send({ type: "tx", board, id: "external", ops: [{ op: "delete", ids: ["r999"] }] });
    const external = await writer.next((m) => m.type === "ack" && m.id === "external", "external ack");
    expect(inbox).toHaveLength(4);
    expect(boards.revision(board)?.rev).toBe(Number(external.rev));

    server.drain(ws);
    expect(inbox.at(-1)).toMatchObject({ type: "snapshot", part: 2, rev: seed.rev });
    expect(boards.metrics.snapshotBytes - before).toBe(sentBytes);
    blocked = false;
    server.drain(ws);
    await Promise.all([sub, tx]);
    expect(inbox.slice(3).map((m) => m.type)).toEqual(["snapshot", "snapshot", "snapshot", "delta", "ack"]);
    expect(inbox[5]).toMatchObject({ part: 3, rev: seed.rev, elements: [{ id: "r999" }] });
    expect(inbox[6]).toMatchObject({ from: seed.rev, rev: external.rev, elements: [{ id: "r999", isDeleted: true }] });
    expect(inbox[7]).toMatchObject({ id: "local", rev: Number(external.rev) + 1 });

    blocked = true;
    const repeat = send({ type: "sub", board });
    const second = send({ type: "sub", board });
    await until(() => inbox.length === 9, "repeat snapshot start");
    expect(inbox[8]).toMatchObject({ type: "snapshot", part: 1 });
    const atClose = boards.metrics.snapshotBytes;
    const flood = Array.from({ length: 2048 }, (_, t) => send({ type: "ping", t }));
    expect(codes).toEqual([4429]);
    await Promise.all([repeat, second, ...flood]);
    server.drain(ws);
    expect(inbox).toHaveLength(9);
    expect(boards.metrics.snapshotBytes).toBe(atClose);
    expect(subs()).toBe(false);
  } finally {
    server.close(ws);
    writer.ws.close();
  }
});

test("a missing board requires explicit creation and cannot be recreated over an archive", async () => {
  const id = "typo-lifecycle";
  const c = await session("typo");
  c.send({ type: "sub", board: id });
  const reply = await c.next((m) => m.type === "error" || m.type === "snapshot", "missing board response");
  expect(reply).toMatchObject({ type: "error", code: "not_found" });
  expect(boards.list().some((b) => b.id === id)).toBe(false);
  const creator = await session("creator");
  creator.send({ type: "sub", board: id, create: true });
  await creator.next((m) => m.type === "snapshot", "explicit create");
  await call("POST", "/b/" + id + "/api/elements", { id: "kept", type: "ellipse", x: 1, y: 2 });
  await boards.lifecycle(id, "archive");
  await until(() => creator.closed() === 4404, "archive disconnect");
  expect(boards.archived()).toContain(id);
  expect(boards.exists(id)).toBe(false);
  await expect(boards.lifecycle(id, "create")).rejects.toThrow();
  const retry = await session("retry");
  retry.send({ type: "sub", board: id, create: true });
  await retry.next((m) => m.type === "error" && m.code === "not_found", "archived");
  await boards.lifecycle(id, "restore");
  const restored = await subscribe(await session("restored"), id);
  expect(restored.elements.map((e) => e.id)).toContain("kept");
  expect(restored.epoch).not.toBe(creator.inbox.find((m) => m.type === "snapshot")?.epoch);
  creator.ws.close();
});
