// Transaction dedupe (docs/PROTOCOL-v2.md "Resends"): a tx resent with the same client id and tx id gets the original
// ack back (rev, results, elements) and nothing is applied twice, also after a daemon restart (a new Registry over the
// same database). Past the retention window (config tx_retention_days, GC) the ids are forgotten.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectAll } from "../src/core/gc.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import type { CanonicalElement, ServerMessage } from "../src/protocol/index.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { V2Server, type V2Socket } from "../src/sidecar/v2.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

/** An engine over the store in `dir` (a restart is a new one over the same directory). */
function engine(dir: string) {
  const db = openDatabase(join(dir, "boards.db"));
  const store = new SqliteStore(db);
  const boards = new Registry(
    async (raw) => raw as never,
    () => {},
    undefined,
    undefined,
    undefined,
    { store },
  );
  const server = new V2Server(boards, { version: "test", instance: crypto.randomUUID() });
  cleanup.push(() => db.close());
  return { boards, server, store };
}

/** A v2 session over a fake socket: messages are collected synchronously. */
async function session(e: ReturnType<typeof engine>, id: string, board: string) {
  const inbox: (ServerMessage & Record<string, unknown>)[] = [];
  const ws: V2Socket = { send: (d) => (inbox.push(JSON.parse(d)), d.length), close: () => {} };
  e.server.open(ws);
  cleanup.push(() => e.server.close(ws));
  const send = (m: unknown) => e.server.message(ws, JSON.stringify(m));
  await send({ type: "hello", protocol: 2, client: { id, kind: "web" } });
  await send({ type: "sub", board });
  return { inbox, send, last: () => inbox.at(-1) as ServerMessage & Record<string, unknown> };
}

const rect = (id: string, x = 0) =>
  complete({ id, type: "rectangle", x, y: 0, width: 20, height: 20 }, 1) as unknown as CanonicalElement;
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "v2-dedupe-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test("a resent tx returns the original ack and applies nothing twice, also after a restart", async () => {
  const d = dir();
  let e = engine(d);
  const a = await session(e, "install-a", "dd");
  const other = await session(e, "install-b", "dd");
  const tx = {
    type: "tx",
    board: "dd",
    id: "t-1",
    ops: [
      { op: "create", element: rect("box") },
      { op: "set", id: "box", fields: { x: 40 } },
    ],
  };
  await a.send(tx);
  const original = a.last();
  expect(original).toMatchObject({ type: "ack", id: "t-1", rev: 1 });
  const deltas = () => other.inbox.filter((m) => m.type === "delta").length;
  expect(deltas()).toBe(1);

  // A resend on the same connection (the ack was lost): the stored ack, flagged, no new revision, no delta.
  await a.send(tx);
  expect(a.last()).toEqual({ ...original, duplicate: true });
  expect(e.boards.get("dd").rev).toBe(1);
  expect(deltas()).toBe(1);

  // Some later change, then a restart.
  await a.send({ type: "tx", board: "dd", id: "t-2", ops: [{ op: "set", id: "box", fields: { y: 5 } }] });
  e = engine(d);
  const back = await session(e, "install-a", "dd");
  await back.send(tx);
  expect(back.last()).toEqual({ ...original, duplicate: true });
  await back.send({ type: "tx", board: "dd", id: "t-2", ops: [{ op: "set", id: "box", fields: { y: 5 } }] });
  expect(back.last()).toMatchObject({ type: "ack", id: "t-2", rev: 2, duplicate: true });
  expect(e.store.board("dd")?.rev).toBe(2);
  expect(e.store.element("dd", "box")?.element).toMatchObject({ x: 40, y: 5 });

  // The same tx id from another client is a different transaction.
  const b = await session(e, "install-b", "dd");
  await b.send({ ...tx, ops: [{ op: "set", id: "box", fields: { x: 99 } }] });
  expect(b.last()).toMatchObject({ type: "ack", id: "t-1", rev: 3 });
  expect(b.last().duplicate).toBeUndefined();
});

test("past the retention window a tx id is forgotten (GC trims tx rows)", async () => {
  const e = engine(dir());
  const a = await session(e, "install-a", "old");
  const tx = { type: "tx", board: "old", id: "t-old", ops: [{ op: "create", element: rect("o") }] };
  await a.send(tx);
  expect(a.last()).toMatchObject({ type: "ack", rev: 1 });
  // Within the window nothing is trimmed.
  expect(collectAll(e.store, { txRetentionMs: 7 * 24 * 3600 * 1000 })).toEqual([]);
  const trimmed = collectAll(e.store, { now: Date.now() + 8 * 24 * 3600 * 1000, txRetentionMs: 7 * 24 * 3600 * 1000 });
  expect(trimmed).toMatchObject([{ board: "old", trimmedTx: 1 }]);
  // Now the resend is a new transaction: the create finds the element live.
  await a.send(tx);
  expect(a.last()).toMatchObject({ type: "ack", rev: 2, results: [{ status: "exists", id: "o" }] });
});
