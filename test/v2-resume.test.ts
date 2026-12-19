// Resume from a revision (docs/PROTOCOL-v2.md "Resume"): sub with `since` gets one combined delta keyed by
// changedRev (tombstones and deleted blocks included) that brings the client's copy to the board's state; an epoch
// mismatch, a revision before the GC horizon or ahead of the board, or too much change falls back to a snapshot.
import { afterAll, expect, test } from "bun:test";
import { handle } from "../src/board/http.ts";
import type { CanonicalElement, ServerMessage } from "../src/protocol/index.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const { boards, server, stop } = startEngine();
afterAll(stop);

type Msg = ServerMessage & Record<string, unknown>;
type Snapshot = Extract<ServerMessage, { type: "snapshot" }>;
type Delta = Extract<ServerMessage, { type: "delta" }>;

async function session(id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/v2`);
  const inbox: Msg[] = [];
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  await until(() => ws.readyState === WebSocket.OPEN, "open");
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const next = (pred: (m: Msg) => boolean, what: string) => until(() => inbox.find(pred), what);
  send({ type: "hello", protocol: 2, client: { id, kind: "web" } });
  await next((m) => m.type === "welcome", "welcome");
  return { ws, inbox, send, next };
}

/** Subscribes and returns what the board sent first: the snapshot parts, or the resume delta. */
async function sub(board: string, since?: { epoch: string; rev: number }) {
  const c = await session(`c-${crypto.randomUUID()}`);
  c.send({ type: "sub", create: true, board, ...(since ? { since } : {}) });
  const first = await c.next((m) => m.type === "snapshot" || m.type === "delta", "first message");
  if (first.type === "delta") return { c, delta: first as Delta, snapshot: undefined };
  const parts = await until(() => {
    const got = c.inbox.filter((m) => m.type === "snapshot") as Snapshot[];
    return got.length === (first as Snapshot).parts && got;
  }, "all parts");
  return { c, delta: undefined, snapshot: { ...parts[0], elements: parts.flatMap((p) => p.elements) } as Snapshot };
}

const call = (method: string, path: string, body?: unknown) =>
  handle(
    boards,
    new Request(`http://127.0.0.1${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
const state = (elements: readonly CanonicalElement[]) =>
  Object.fromEntries(elements.map((e) => [e.id, `${e.version}:${e.versionNonce}`]));

test("reconnecting with since gets one combined delta that brings the copy up to date", async () => {
  const writer = await session("writer");
  writer.send({ type: "sub", create: true, board: "res" });
  await writer.next((m) => m.type === "snapshot", "writer snapshot");
  let n = 0;
  const tx = async (ops: unknown[]) => {
    const id = `w${n++}`;
    writer.send({ type: "tx", board: "res", id, ops });
    return writer.next((m) => (m.type === "ack" || m.type === "nack") && m.id === id, id);
  };
  await tx([
    { op: "create", element: rect("keep") },
    { op: "create", element: rect("move") },
    { op: "create", element: rect("drop") },
  ]);
  expect((await call("PUT", "/b/res/api/blocks/old", { source: "flowchart LR\nA-->B", x: 0, y: 200 })).status).toBe(
    200,
  );
  await boards.get("res").settled();

  // A reader takes a snapshot, then goes away while the board changes.
  const { c: reader, snapshot } = await sub("res");
  if (!snapshot) throw new Error("expected a snapshot");
  const copy = new Map(snapshot.elements.map((e) => [e.id, e]));
  const copyBlocks = new Map(snapshot.blocks.map((b) => [b.id, b]));
  reader.ws.close();

  await tx([{ op: "set", id: "move", fields: { x: 300 } }]);
  await tx([{ op: "delete", ids: ["drop"] }]);
  await tx([{ op: "create", element: rect("new", 500) }]);
  expect((await call("DELETE", "/b/res/api/blocks/old")).status).toBe(200);
  expect((await call("PUT", "/b/res/api/blocks/fresh", { source: "flowchart LR\nC-->D", x: 0, y: 400 })).status).toBe(
    200,
  );
  await boards.get("res").settled();
  const rev = boards.get("res").rev;

  const { delta, snapshot: again } = await sub("res", { epoch: snapshot.epoch, rev: snapshot.rev });
  expect(again).toBeUndefined();
  if (!delta) throw new Error("expected a delta");
  expect(delta).toMatchObject({ from: snapshot.rev, rev, tx: null });
  const ids = delta.elements.map((e) => e.id);
  expect(ids).toEqual(expect.arrayContaining(["move", "drop", "new"]));
  expect(ids).not.toContain("keep");
  expect(delta.elements.find((e) => e.id === "drop")).toMatchObject({ isDeleted: true });
  expect(delta.blocks.find((b) => b.id === "old")).toEqual({ id: "old", block: null });
  expect(delta.blocks.find((b) => b.id === "fresh")?.block).toMatchObject({ id: "fresh" });

  // Applying the delta gives exactly what a fresh subscriber sees.
  for (const e of delta.elements) {
    if (e.isDeleted) copy.delete(e.id);
    else copy.set(e.id, e);
  }
  for (const b of delta.blocks) {
    if (b.block) copyBlocks.set(b.id, b.block);
    else copyBlocks.delete(b.id);
  }
  const { snapshot: fresh } = await sub("res");
  if (!fresh) throw new Error("expected a snapshot");
  expect(state([...copy.values()])).toEqual(state(fresh.elements));
  expect([...copyBlocks.keys()].sort()).toEqual(fresh.blocks.map((b) => b.id).sort());

  // Resubscribing at the current revision: an empty resume delta, then live deltas continue from it.
  const { c: live, delta: empty } = await sub("res", { epoch: snapshot.epoch, rev });
  expect(empty).toMatchObject({ from: rev, rev, tx: null, elements: [], blocks: [] });
  await tx([{ op: "set", id: "keep", fields: { y: 9 } }]);
  expect(await live.next((m) => m.type === "delta" && m.tx !== null, "live delta")).toMatchObject({
    from: rev,
    rev: rev + 1,
  });
});

test("an unusable since falls back to a snapshot", async () => {
  const writer = await session("writer-2");
  writer.send({ type: "sub", create: true, board: "fallback" });
  await writer.next((m) => m.type === "snapshot", "snapshot");
  writer.send({ type: "tx", board: "fallback", id: "c1", ops: [{ op: "create", element: rect("a") }] });
  await writer.next((m) => m.type === "ack", "ack");
  const { snapshot } = await sub("fallback");
  if (!snapshot) throw new Error("expected a snapshot");
  const { epoch, rev } = snapshot;

  // Another epoch (the board was recreated or restored), a revision ahead of the board, one before the GC horizon.
  for (const since of [
    { epoch: "another-epoch", rev },
    { epoch, rev: rev + 5 },
  ]) {
    const r = await sub("fallback", since);
    expect(r.delta).toBeUndefined();
    expect(r.snapshot).toMatchObject({ epoch, rev });
  }
  boards.get("fallback").canon.setGcRev("fallback", rev);
  writer.send({ type: "tx", board: "fallback", id: "c2", ops: [{ op: "create", element: rect("b") }] });
  await writer.next((m) => m.type === "ack" && m.id === "c2", "ack 2");
  const old = await sub("fallback", { epoch, rev: rev - 1 });
  expect(old.delta).toBeUndefined();
  expect(old.snapshot?.rev).toBe(rev + 1);
  const atHorizon = await sub("fallback", { epoch, rev });
  expect(atHorizon.delta).toMatchObject({ from: rev, rev: rev + 1 });
});

test("more change than one snapshot part is sent as a snapshot instead", async () => {
  const writer = await session("writer-3");
  writer.send({ type: "sub", create: true, board: "lots" });
  const first = (await writer.next((m) => m.type === "snapshot", "snapshot")) as Snapshot;
  const ops = Array.from({ length: 501 }, (_, i) => ({ op: "create", element: rect(`e${i}`, i) }));
  writer.send({ type: "tx", board: "lots", id: "bulk", ops });
  await writer.next((m) => m.type === "ack", "ack");
  const r = await sub("lots", { epoch: first.epoch, rev: first.rev });
  expect(r.delta).toBeUndefined();
  expect(r.snapshot?.elements.length).toBe(501);
});
