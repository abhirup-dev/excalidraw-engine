// Large shorthand writes over the v2 agent API (eng-2xt.18.13). A change derived from shorthand with more ops than
// one transaction takes (an import of 2,001 shapes; 1,001 containers whose label generates a bound text) used to be
// refused as `too_large`, before chunking. It now goes in as consecutive transactions inside one
// SQLite transaction, with atomic writes: every chunk commits or none, subscribers hear one revision per chunk,
// and the request's receipt covers them all. A transaction sent as ops keeps the per-transaction limit.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../client/session.ts";
import { run } from "../src/board/cli.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { Comments } from "../src/core/comments.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { MAX_OPS } from "../src/core/tx.ts";
import { MAX_ID_LENGTH, MAX_MESSAGE_BYTES, type ServerMessage, serverMessageProblems } from "../src/protocol/index.ts";
import { blobRoutes } from "../src/sidecar/blob-routes.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";
import { startEngine, until } from "./support/v2-engine.ts";

/** While set, the converter bends that arrow's last point to one no element may carry: a create op the store refuses. */
let broken: string | undefined;
const dir = mkdtempSync(join(tmpdir(), "v2-large-"));
const db = openDatabase(join(dir, "boards.db"));
const store = new SqliteStore(db);
const blobs = new BlobStore(db, join(dir, "blobs"));
const comments = new Comments(store);
const boards = new Registry(
  async (raw) => {
    const prepared = await prepareElements(raw);
    return broken
      ? prepared.map((e) =>
          e.id === broken
            ? ({
                ...e,
                points: [
                  [0, 0],
                  [Number.NaN, Number.NaN],
                ],
              } as typeof e)
            : e,
        )
      : prepared;
  },
  () => {},
  { store, blobs, comments },
);
const engine = startEngine(boards);
afterAll(() => {
  engine.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const CLIENT = "large-writes";
type Answer = Record<string, unknown> & { http: number };
async function post(
  board: string,
  action: string,
  body: object,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await fetch(`${engine.server.url.origin}/v2/boards/${board}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-id": CLIENT, ...headers },
    body: JSON.stringify(body),
  });
  return { http: res.status, ...((await res.json()) as Record<string, unknown>) };
}
const get = async (board: string, action: string) =>
  (await (await fetch(`${engine.server.url.origin}/v2/boards/${board}/${action}`)).json()) as Record<string, unknown>;
let seq = 0;
async function create() {
  const board = `large-${++seq}`;
  await boards.lifecycle(board, "create");
  return board;
}
/** The guards of the board's current state, as a client that just read it sends them. */
async function guards(board: string) {
  const row = store.board(board)!;
  return { ifEpoch: row.epoch, ifRev: row.rev };
}

const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);
const rect = (id: string, x = 0) => ({ id, type: "rectangle", x, y: 0, width: 20, height: 20 });
/** A container whose label is shorthand for a bound text: two elements, so two ops. */
const labelled = (id: string, x = 0) => ({ ...rect(id, x), width: 80, height: 40, label: { text: `Label ${x}` } });
const arrow = (id: string, x = 0) => ({
  ...rect(id, x),
  height: 0,
  type: "arrow",
  points: [
    [0, 0],
    [20, 0],
  ],
});
const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const image = (id: string, n: number, x = 0) => ({
  id,
  type: "image",
  x,
  y: 0,
  width: 10,
  height: 10,
  fileId: `f${n}`,
});
/** `count` images in portable form (a `.excalidraw` scene's elements and files), each with its own bytes. */
const images = (count: number, from = 0) => ({
  elements: range(count, from).map((n) => image(`pic${n}`, n, n)),
  files: Object.fromEntries(
    range(count, from).map((n) => [
      `f${n}`,
      {
        id: `f${n}`,
        mimeType: "image/png",
        dataURL: `data:image/png;base64,${Buffer.from(png(n)).toString("base64")}`,
      },
    ]),
  ),
});
const ids = (list: unknown) => (list as { id: string }[]).map((e) => e.id);
const described = async (board: string) => ids((await get(board, "describe")).elements);
const audit = (board: string, after = 0) =>
  store.audit(board, after, 20).map((t) => ({ rev: t.rev, txId: t.txId, client: t.client, summary: t.summary }));

/** An in-process v2 session subscribed to `board`, starting with its snapshot. */
async function watcher(id: string, board: string) {
  const inbox: ServerMessage[] = [];
  const sub: V2Sub = {
    id,
    client: { id, kind: "web" },
    actor: { kind: "human" },
    send: (d) => inbox.push(JSON.parse(d)),
  };
  await boards.v2Subscribe(sub, board, undefined, true);
  const deltas = () => inbox.filter((m): m is Extract<ServerMessage, { type: "delta" }> => m.type === "delta");
  return { sub, deltas };
}

/** The compatibility CLI, in this process, its output captured. */
async function cli(args: string[], stdin: string, board: string) {
  let out = "";
  let err = "";
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = ((data: string | Uint8Array) => {
    out += String(data);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((data: string | Uint8Array) => {
    err += String(data);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await run(args, {
      url: `${engine.server.url.origin}/b/${board}`,
      autoCreate: true,
      stdin: async () => stdin,
    });
    return { code, out, err };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

/** A session on the real /v2 socket. */
type Msg = ServerMessage & Record<string, unknown>;
type Delta = Extract<ServerMessage, { type: "delta" }>;
type Snapshot = Extract<ServerMessage, { type: "snapshot" }>;
async function session(id: string) {
  const ws = new WebSocket(engine.url);
  const inbox: Msg[] = [];
  const frameBytes: number[] = [];
  ws.onmessage = (e) => {
    const wire = String(e.data);
    frameBytes.push(Buffer.byteLength(wire));
    inbox.push(JSON.parse(wire));
  };
  await until(() => ws.readyState === WebSocket.OPEN, "open");
  ws.send(JSON.stringify({ type: "hello", protocol: 2, client: { id, kind: "web", name: id } }));
  await until(() => inbox.some((m) => m.type === "welcome"), "welcome");
  const send = (m: object) => ws.send(JSON.stringify(m));
  const ofType = <T extends Msg["type"]>(type: T) =>
    inbox.filter((m): m is Extract<Msg, { type: T }> => m.type === type);
  return { ws, inbox, frameBytes, send, ofType };
}

test("the CLI imports more shapes than one transaction takes, plain or labelled", async () => {
  const shapes = range(MAX_OPS + 1).map((i) => rect(`s${i}`, i));
  const plain = await cli(["import", "-"], JSON.stringify({ elements: shapes }), "cli-plain");
  expect(plain.code, plain.err).toBe(0);
  expect(JSON.parse(plain.out)).toMatchObject({ success: true, imported: MAX_OPS + 1, mode: "merge" });
  expect(store.elements("cli-plain")).toHaveLength(MAX_OPS + 1);

  const containers = range(1001).map((i) => labelled(`c${i}`, i));
  const withLabels = await cli(["import", "-"], JSON.stringify({ elements: containers }), "cli-labelled");
  expect(withLabels.code, withLabels.err).toBe(0);
  expect(JSON.parse(withLabels.out)).toMatchObject({ success: true, imported: 1001 });
  // Every label is an element of the store, folded back into its container for the raw model.
  expect(store.elements("cli-labelled")).toHaveLength(2002);
  expect(boards.read("cli-labelled").shorthandElements()).toHaveLength(1001);

  const replaced = await cli(["import", "-", "--replace"], JSON.stringify({ elements: shapes }), "cli-labelled");
  expect(replaced.code, replaced.err).toBe(0);
  expect(JSON.parse(replaced.out)).toMatchObject({ success: true, imported: MAX_OPS + 1, mode: "replace" });
  expect(ids(boards.read("cli-labelled").shorthandElements())).toEqual(shapes.map((e) => e.id));
});

test("a shorthand write over MAX_OPS goes in as consecutive transactions and answers with one receipt", async () => {
  const board = await create();
  const elements = range(MAX_OPS + 1).map((i) => rect(`e${i}`, i));
  const expected = elements.map((e) => e.id);
  const first = await post(board, "append", { id: "big", elements });
  expect(first).toMatchObject({ http: 200, type: "ack", id: "big", rev: 2 });
  expect(ids(first.elements)).toEqual(expected);
  expect(ids(first.results)).toEqual(expected);
  expect(first.warnings).toEqual([]);
  expect(await described(board)).toEqual(expected);
  expect(boards.read(board).shorthandElements()).toHaveLength(MAX_OPS + 1);

  // One revision per chunk, each recorded as this client's transaction; the request's receipt covers both.
  expect(audit(board)).toEqual([
    { rev: 1, txId: expect.any(String), client: CLIENT, summary: { ops: { create: MAX_OPS }, changed: MAX_OPS } },
    { rev: 2, txId: expect.any(String), client: CLIENT, summary: { ops: { create: 1 }, changed: 1 } },
  ]);
  const receipt = store.findTx(board, CLIENT, "big")!;
  expect(receipt).toMatchObject({
    rev: 2,
    epoch: store.board(board)?.epoch,
    txId: "big",
    summary: { ops: { create: MAX_OPS + 1 }, changed: MAX_OPS + 1, chunks: 2 },
  });
  expect(ids((receipt.ack as { elements: unknown[] }).elements)).toEqual(expected);

  // A write that fits one transaction is still one transaction, under the request's own id.
  await post(board, "append", { id: "small", elements: [rect("small")] });
  expect(audit(board, 2)).toMatchObject([{ rev: 3, txId: "small", summary: { ops: { create: 1 } } }]);
});

test("a resend answers with the same receipt and applies nothing", async () => {
  const board = await create();
  const elements = range(MAX_OPS + 5).map((i) => rect(`e${i}`, i));
  const body = { id: "once", elements };
  const first = await post(board, "append", body);
  const later = await post(board, "append", { id: "later", elements: [rect("later", 9)] });
  const again = await post(board, "append", body);
  expect(again).toMatchObject({ http: 200, type: "ack", id: "once", rev: first.rev, duplicate: true });
  // Everything the first answer reported, although another write happened in between.
  for (const key of ["results", "elements", "blocks", "touched"]) expect(again[key]).toEqual(first[key]);
  expect(store.board(board)?.rev).toBe(Number(later.rev));
  expect(store.elements(board)).toHaveLength(MAX_OPS + 6);
  expect(audit(board)).toHaveLength(3);

  // A transaction sent as ops under the same id is that resend, not a second change.
  const raw = await post(board, "tx", { id: "once", ops: [{ op: "delete", ids: ["e0"] }] });
  expect(raw).toMatchObject({ http: 200, type: "ack", id: "once", rev: first.rev, duplicate: true });
  expect(ids(raw.elements)).toEqual(ids(first.elements));
  expect(store.element(board, "e0")?.element.isDeleted).toBe(false);
});

test("replace and restore of a large scene are each one change", async () => {
  const board = await create();
  await post(board, "append", { id: "old", elements: range(MAX_OPS + 1).map((i) => rect(`old${i}`, i)) });
  const before = await guards(board);
  const after = range(MAX_OPS + 1).map((i) => rect(`new${i}`, i));
  const expected = after.map((e) => e.id);
  const swapped = await post(board, "replace", { id: "swap", elements: after, ...before });
  // The tombstones and the first MAX_OPS - 1 creates, then the last two creates.
  expect(swapped).toMatchObject({ http: 200, rev: before.ifRev + 2 });
  const changed = swapped.elements as { id: string; isDeleted?: boolean }[];
  expect(changed.filter((e) => e.isDeleted)).toHaveLength(MAX_OPS + 1);
  expect(changed.filter((e) => !e.isDeleted).map((e) => e.id)).toEqual(expected);
  expect(audit(board, before.ifRev).map((t) => t.summary)).toEqual([
    { ops: { create: MAX_OPS - 1, delete: 1 }, changed: 2 * MAX_OPS },
    { ops: { create: 2 }, changed: 2 },
  ]);
  expect(await described(board)).toEqual(expected);
  expect(ids(boards.read(board).shorthandElements())).toEqual(expected);

  // A snapshot of the large scene restores in chunks as well.
  const saved = await post(board, "snapshot", { id: "save", name: "all" });
  expect(saved).toMatchObject({ http: 200, snapshot: { name: "all", elementCount: MAX_OPS + 1 } });
  const cleared = await post(board, "clear", { id: "clear", ...(await guards(board)) });
  expect(cleared).toMatchObject({ http: 200, cleared: MAX_OPS + 1 });
  expect(await described(board)).toEqual([]);
  const at = await guards(board);
  const restored = await post(board, "restore-snapshot", { id: "back", name: "all", ...at });
  expect(restored).toMatchObject({
    http: 200,
    rev: at.ifRev + 2,
    snapshot: { name: "all", elementCount: MAX_OPS + 1 },
  });
  expect(await described(board)).toEqual(expected);
  expect(ids(boards.read(board).shorthandElements())).toEqual(expected);
  expect(new Set(audit(board, at.ifRev).map((t) => t.txId)).size).toBe(2);
});

test("a dry run of a large write commits nothing: no revision, element, file or receipt", async () => {
  const board = await create();
  const pics = images(5);
  const body = {
    id: "dry",
    elements: [...range(MAX_OPS).map((i) => rect(`r${i}`, i)), ...pics.elements],
    files: pics.files,
  };
  const preview = await post(board, "append", { ...body, dryRun: true });
  expect(preview).toMatchObject({ http: 200, type: "ack", id: "dry", rev: 0, dryRun: true });
  expect(ids(preview.elements)).toEqual(body.elements.map((e) => e.id));
  expect(store.board(board)?.rev).toBe(0);
  expect(store.elements(board)).toEqual([]);
  expect(blobs.files(board)).toEqual([]);
  expect(store.findTx(board, CLIENT, "dry")).toBeNull();
  expect(audit(board)).toEqual([]);

  // The same request, for real, is a write.
  const real = await post(board, "append", body);
  expect(real).toMatchObject({ http: 200, type: "ack", rev: 2 });
  expect(store.elements(board)).toHaveLength(MAX_OPS + 5);
  expect(blobs.files(board)).toHaveLength(5);
});

test("a large write keeps its guards: a stale revision or another history refuses it untouched", async () => {
  const board = await create();
  await post(board, "append", { id: "seed", elements: [rect("seed")] });
  const { ifEpoch } = await guards(board);
  const elements = range(MAX_OPS + 1).map((i) => rect(`e${i}`, i));
  const stale = await post(board, "replace", { id: "stale", elements, ifEpoch, ifRev: 0 });
  expect(stale).toMatchObject({ http: 409, code: "precondition_failed", message: "Revision changed", rev: 1 });
  const elsewhere = await post(board, "replace", { id: "elsewhere", elements, ifEpoch: "another-history", ifRev: 1 });
  expect(elsewhere).toMatchObject({
    http: 409,
    code: "precondition_failed",
    message: "Board history changed. Read a fresh export.",
  });
  expect(await described(board)).toEqual(["seed"]);
  expect(store.findTx(board, CLIENT, "stale")).toBeNull();
  expect(store.findTx(board, CLIENT, "elsewhere")).toBeNull();

  // A refused id was never recorded: the guarded write goes through under it.
  const fresh = await post(board, "replace", { id: "stale", elements, ...(await guards(board)) });
  expect(fresh).toMatchObject({ http: 200, rev: 3 });
  expect(await described(board)).toEqual(elements.map((e) => e.id));
});

test("a transaction sent as ops keeps the per-transaction limit", async () => {
  const board = await create();
  const ops = range(MAX_OPS + 1).map((i) => ({ op: "create" as const, element: complete(rect(`t${i}`, i), 1) }));
  expect(await post(board, "tx", { id: "http", ops })).toMatchObject({
    http: 400,
    code: "too_large",
    message: `at most ${MAX_OPS} ops per transaction`,
  });
  const socket = await watcher("socket-client", board);
  expect(await boards.v2Transact(socket.sub, { type: "tx", board, id: "socket", ops })).toMatchObject({
    type: "nack",
    id: "socket",
    code: "too_large",
  });
  expect(await described(board)).toEqual([]);
  expect(store.board(board)?.rev).toBe(0);
});

test("a refused chunk refuses the whole write: the earlier chunks leave nothing, and the id is free to retry", async () => {
  const board = await create();
  await post(board, "append", { id: "seed", elements: [rect("keep")] });
  const pics = images(5);
  // The first chunk is sound: MAX_OPS ops with the five images among them. The arrow after them cannot be stored.
  const body = {
    elements: [
      ...range(MAX_OPS - 5).map((i) => rect(`r${i}`, i)),
      ...pics.elements,
      ...range(5).map((i) => rect(`t${i}`, i)),
      arrow("broken"),
    ],
    files: pics.files,
  };
  broken = "broken";
  let refused: Answer;
  try {
    refused = await post(board, "append", { id: "retry-me", ...body });
  } finally {
    broken = undefined;
  }
  expect(refused).toMatchObject({ http: 400, code: "invalid" });
  expect(String(refused.message)).toContain("points: invalid");
  expect(store.board(board)?.rev).toBe(1);
  expect(await described(board)).toEqual(["keep"]);
  expect(boards.read(board).shorthandElements()).toHaveLength(1);
  expect(blobs.files(board)).toEqual([]);
  expect(audit(board, 1)).toEqual([]);
  expect(store.findTx(board, CLIENT, "retry-me")).toBeNull();

  // Nothing of the refusal lingers under the id: not the elements, the file mappings, nor a receipt.
  const retried = await post(board, "append", { id: "retry-me", ...body });
  expect(retried).toMatchObject({ http: 200, rev: 3 });
  expect(store.elements(board)).toHaveLength(MAX_OPS + 7);
  expect(blobs.files(board)).toHaveLength(5);
});

test("the images of a large write commit with it, and each delta names the files its elements need", async () => {
  const board = await create();
  const watch = await watcher("file-watcher", board);
  const pics = images(300);
  // MAX_OPS ops in the first chunk: 1,900 rectangles and the first 100 images. The other 200 images follow.
  const elements = [...range(MAX_OPS - 100).map((i) => rect(`r${i}`, i)), ...pics.elements];
  const done = await post(board, "append", { id: "pics", elements, files: pics.files });
  expect(done).toMatchObject({ http: 200, rev: 2 });
  const deltas = watch.deltas();
  expect(deltas).toHaveLength(2);
  const [first, second] = deltas as [Delta, Delta];
  // The delta of the revision the files were staged at names every file; the next names its own images' files.
  expect([first.from, first.rev, first.elements.length]).toEqual([0, 1, MAX_OPS]);
  expect(Object.keys(first.files)).toHaveLength(300);
  expect([second.from, second.rev, second.elements.length]).toEqual([1, 2, 200]);
  expect(Object.keys(second.files)).toEqual(range(200, 100).map((n) => `f${n}`));
  expect(new Set(blobs.files(board).map((f) => f.rev))).toEqual(new Set([1]));
  // Shorthand reads can still return the stored files inline.
  expect(boards.read(board).shorthandElement("pic7").customData).toMatchObject({
    agentFile: { id: "f7", mimeType: "image/png" },
  });
  expect(boards.read(board).shorthandElement("pic299").customData).toMatchObject({ agentFile: { id: "f299" } });
  expect((await get(board, "export?portable=1")).files).toHaveProperty("f299");
});

test("subscribers hear every chunk in revision order; a client that reconnects gets the whole change", async () => {
  const board = await create();
  const client = await session("watcher");
  client.send({ type: "sub", create: true, board });
  await until(() => client.ofType("snapshot").length === 1, "snapshot");
  const elements = range(MAX_OPS + 1).map((i) => rect(`e${i}`, i));
  const expected = elements.map((e) => e.id);
  const done = await post(board, "append", { id: "w".repeat(MAX_ID_LENGTH), elements });
  expect(done).toMatchObject({ http: 200, rev: 2 });
  await until(() => client.ofType("delta").length === 2, "both deltas");
  const deltas = client.ofType("delta");
  const [first, second] = audit(board);
  expect(deltas.map((d) => [d.from, d.rev, d.elements.length, d.tx?.id])).toEqual([
    [0, 1, MAX_OPS, first?.txId],
    [1, 2, 1, second?.txId],
  ]);
  expect(deltas.flatMap((d) => ids(d.elements))).toEqual(expected);
  // Each frame is one a client accepts: valid under the protocol and within its message limit.
  for (const delta of deltas) {
    expect(serverMessageProblems(delta)).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(delta))).toBeLessThan(MAX_MESSAGE_BYTES);
  }
  expect(client.ofType("error")).toEqual([]);
  client.ws.close();

  // From before the write, more has changed than one resume delta carries: the scene comes in parts.
  const { epoch } = store.board(board)!;
  const reconnected = await session("reconnected");
  reconnected.send({ type: "sub", board, since: { epoch, rev: 0 } });
  await until(
    () => reconnected.ofType("snapshot").length === (reconnected.ofType("snapshot")[0]?.parts ?? -1),
    "every part",
  );
  const parts = reconnected.ofType("snapshot");
  expect(parts.map((p) => [p.part, p.parts, p.rev, p.elements.length])).toEqual([
    [1, 5, 2, 500],
    [2, 5, 2, 500],
    [3, 5, 2, 500],
    [4, 5, 2, 500],
    [5, 5, 2, 1],
  ]);
  expect(parts.flatMap((p) => ids(p.elements))).toEqual(expected);
  for (const part of parts) expect(serverMessageProblems(part)).toEqual([]);
  reconnected.ws.close();

  // A client that saw the first chunk only resumes with the rest.
  const midway = await session("midway");
  midway.send({ type: "sub", board, since: { epoch, rev: 1 } });
  await until(() => midway.ofType("delta").length === 1, "resume delta");
  const resume = midway.ofType("delta")[0]!;
  expect(resume).toMatchObject({ type: "delta", tx: null, from: 1, rev: 2 });
  expect(ids(resume.elements)).toEqual(expected.slice(MAX_OPS));
  midway.ws.close();
});

test("a large write leaves adjacent request IDs available to the same client", async () => {
  const board = await create();
  await post(board, "append", { id: "clash-2", elements: [rect("first")] });
  const elements = range(MAX_OPS + 1).map((i) => rect(`e${i}`, i));
  const done = await post(board, "append", { id: "clash", elements });
  expect(done).toMatchObject({ http: 200, rev: 3 });
  const next = await post(board, "append", { id: "clash-1", elements: [rect("last")] });
  expect(next).toMatchObject({ http: 200, rev: 4 });
  expect(await described(board)).toContain("last");
});

test.serial("a generated chunk ID cannot shadow the caller's receipt", async () => {
  const board = await create();
  const id = crypto.randomUUID();
  const elements = range(MAX_OPS + 1).map((i) => rect(`e${i}`, i));
  const generator = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    const result = await post(board, "append", { id, elements });
    expect(result.http).toBe(409);
  } finally {
    generator.mockRestore();
  }
  expect(audit(board)).toEqual([]);
  expect(store.findTx(board, CLIENT, id)).toBeNull();
  expect((await post(board, "append", { id, elements })).rev).toBe(2);
});

test.each([
  { label: "2,001 ASCII elements", count: MAX_OPS + 1, note: "x".repeat(3_000) },
  { label: "400 multibyte elements", count: 400, note: "é".repeat(6_000) },
  { label: "24 MB across 400 elements", count: 400, note: "x".repeat(60_000) },
])(
  "$label fit on the live and reconnect sockets",
  async ({ count, note }) => {
    const board = await create();
    const live = await session("heavy-live");
    live.send({ type: "sub", board });
    const initial = await until(() => live.ofType("snapshot")[0], "initial snapshot");
    const elements = range(count).map((i) => ({ ...rect(`heavy${i}`, i), customData: { note } }));
    const body = { id: "heavy", elements };
    const done = await post(board, "append", body);
    expect(done).toMatchObject({ http: 200, type: "ack" });
    expect(ids(done.elements)).toEqual(ids(elements));

    await until(() => {
      if (live.ws.readyState !== WebSocket.OPEN)
        throw new Error(`live socket closed at revisions ${live.ofType("delta").map((d) => d.rev)} of ${done.rev}`);
      return live.ofType("delta").at(-1)?.rev === done.rev;
    }, "final live delta");
    const deltas = live.ofType("delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(Math.max(...live.frameBytes)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(deltas.flatMap((d) => ids(d.elements))).toEqual(ids(elements));
    const published = deltas.map((d) => [d.rev, d.tx?.id ?? ""]);
    expect(audit(board).map((t) => [t.rev, t.txId])).toEqual(published);
    expect(deltas.map((d) => [d.from, d.rev])).toEqual(deltas.map((_, i) => [i, i + 1]));
    expect(deltas.every((d) => !serverMessageProblems(d).length)).toBe(true);

    const retry = await post(board, "append", body);
    expect(retry).toMatchObject({ http: 200, rev: done.rev, duplicate: true });
    expect(retry.elements).toEqual(done.elements as object[]);
    live.send({ type: "ping", t: 17 });
    await until(() => live.inbox.some((m) => m.type === "pong" && m.t === 17), "live pong");
    expect(live.ofType("delta").map((d) => [d.rev, d.tx?.id ?? ""])).toEqual(published);
    expect(live.ofType("snapshot")).toHaveLength(1);
    expect(live.ofType("error")).toEqual([]);
    live.ws.close();

    const reconnected = await session("heavy-reconnect");
    reconnected.send({ type: "sub", board, since: { epoch: initial.epoch, rev: initial.rev } });
    const last = await until(() => {
      const part = reconnected.ofType("snapshot").at(-1);
      return part && part.part === part.parts && part;
    }, "last bounded snapshot part");
    const parts = reconnected.ofType("snapshot");
    expect(last.rev).toBe(done.rev as number);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => !serverMessageProblems(part).length)).toBe(true);
    expect(done.elements).toEqual(parts.flatMap((part) => part.elements));
    expect(Math.max(...reconnected.frameBytes)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(reconnected.ofType("delta")).toEqual([]);
    expect(reconnected.ofType("error")).toEqual([]);
    reconnected.send({ type: "ping", t: 18 });
    await until(() => reconnected.inbox.some((m) => m.type === "pong" && m.t === 18), "reconnected pong");
    expect(reconnected.ofType("snapshot").map((part) => part.part)).toEqual(range(last.parts, 1));
    reconnected.ws.close();
  },
  20_000,
);

test("an unrepresentable element rolls back earlier trial chunks, files and the receipt", async () => {
  const board = await create();
  const pics = images(1);
  const tooBig = { ...rect("too-big"), customData: { note: "é".repeat(MAX_MESSAGE_BYTES / 2) } };
  const body = { id: "retry-size", elements: [rect("first"), ...pics.elements, tooBig], files: pics.files };
  const preview = await post(board, "append", { ...body, dryRun: true });
  expect(preview).toMatchObject({ http: 400, code: "too_large", rev: 0 });
  const refused = await post(board, "append", body);
  expect(refused).toMatchObject({ http: 400, code: "too_large", rev: 0 });
  expect(store.board(board)?.rev).toBe(0);
  expect(await described(board)).toEqual([]);
  expect(blobs.files(board)).toEqual([]);
  expect(audit(board)).toEqual([]);
  expect(store.findTx(board, CLIENT, body.id)).toBeNull();

  const watch = await session("after-refusal");
  watch.send({ type: "sub", board });
  expect(await until(() => watch.ofType("snapshot")[0], "unchanged snapshot")).toMatchObject({ rev: 0, elements: [] });
  expect(await post(board, "append", body)).toMatchObject({ http: 400, code: "too_large", rev: 0 });
  watch.send({ type: "ping", t: 19 });
  await until(() => watch.inbox.some((m) => m.type === "pong" && m.t === 19), "pong after refusal");
  expect(watch.ofType("delta")).toEqual([]);
  const retried = await post(board, "append", { ...pics, id: body.id });
  expect(retried).toMatchObject({ http: 200, rev: 1 });
  const delta = await until(() => watch.ofType("delta")[0], "successful retry");
  expect(delta).toMatchObject({ from: 0, rev: 1 });
  expect(Object.keys(delta.files)).toEqual(["f0"]);
  watch.ws.close();
}, 20_000);

test("an oversized tombstone delta is split for shorthand, while raw tx stays atomic", async () => {
  const board = await create();
  const elements = range(30).map((i) => ({
    ...rect(`heavy${i}`, i),
    customData: { note: "x".repeat(150_000) },
  }));
  const initial = await post(board, "append", { id: "heavy", elements });
  expect(initial.http).toBe(200);
  const live = await session("heavy-clear");
  live.send({ type: "sub", board });
  await until(() => {
    const part = live.ofType("snapshot").at(-1);
    return part && part.part === part.parts;
  }, "initial snapshots");

  // The incoming tx is small, but the ack would contain all of the full tombstones.
  live.send({ type: "tx", board, id: "raw-clear", ops: [{ op: "delete", ids: ids(elements) }] });
  const refusal = await until(() => live.ofType("nack")[0], "raw tx refusal");
  expect(refusal).toMatchObject({ id: "raw-clear", code: "too_large", rev: initial.rev });
  expect(store.findTx(board, "heavy-clear", "raw-clear")).toBeNull();
  expect(await described(board)).toEqual(ids(elements));

  const cleared = await post(board, "clear", { id: "clear", ...(await guards(board)) });
  expect(cleared.http).toBe(200);
  await until(() => live.ofType("delta").at(-1)?.rev === cleared.rev, "last clear delta");
  const deltas = live.ofType("delta");
  expect(deltas).toHaveLength(2);
  expect(deltas.flatMap((d) => d.elements).every((e) => e.isDeleted)).toBe(true);
  expect(deltas.flatMap((d) => ids(d.elements))).toEqual(ids(elements));
  expect(await described(board)).toEqual([]);
  expect(Math.max(...live.frameBytes)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  live.ws.close();
}, 20_000);

test("a socket confirms an oversized HTTP receipt without repeating the payload", async () => {
  const board = await create();
  const elements = range(400).map((i) => ({ ...rect(`r${i}`, i), customData: { note: "x".repeat(12000) } }));
  const body = { id: "shared-id", elements };
  const first = await post(board, "append", body);
  expect(first.http).toBe(200);
  const client = await session(CLIENT);
  try {
    client.send({ type: "sub", board });
    await until(() => {
      const part = client.ofType("snapshot").at(-1);
      return part && part.part === part.parts;
    }, "full snapshot");
    client.send({ type: "tx", board, id: body.id, ops: [{ op: "delete", ids: ["r0"] }] });
    const result = await until(() => client.inbox.find((m) => m.type === "ack" || m.type === "nack"), "replay reply");
    expect(result).toEqual({
      type: "ack",
      board,
      id: body.id,
      rev: Number(first.rev),
      duplicate: true,
      results: [],
      elements: [],
      blocks: [],
    });
    expect(serverMessageProblems(result)).toEqual([]);
    expect(Math.max(...client.frameBytes)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(await described(board)).toEqual(ids(elements));
    const again = await post(board, "append", body);
    expect(again).toMatchObject({ rev: first.rev, duplicate: true });
    expect(ids(again.elements)).toEqual(ids(elements));
  } finally {
    client.ws.close();
  }
});

test("fresh and stale sockets can read an indivisible historical element in its own part", async () => {
  const board = await create();
  const elements = [rect("before"), rect("legacy"), rect("after")];
  expect((await post(board, "append", { id: "seed", elements })).http).toBe(200);
  const note = "é".repeat(2_250_000);
  // Simulate a pre-limit row without weakening new-write validation.
  db.query("UPDATE elements SET json = ? WHERE board = ? AND id = ?").run(
    JSON.stringify({ ...store.element(board, "legacy")!.element, customData: { note } }),
    board,
    "legacy",
  );
  const { epoch } = store.board(board)!;
  for (const since of [undefined, { epoch, rev: 0 }]) {
    const peer = await session("legacy-" + String(!!since));
    try {
      peer.send({ type: "sub", board, since });
      peer.send({ type: "ping", t: 42 });
      await until(() => peer.inbox.some((m) => m.type === "pong" || m.type === "error"), "snapshot response");
      expect(peer.ofType("error")).toEqual([]);
      const parts = peer.ofType("snapshot");
      expect(parts.map((p) => p.elements.map((e) => e.id))).toEqual([["before"], ["legacy"], ["after"]]);
      expect(parts[1]!.elements[0]!.customData).toEqual({ note });
      expect(peer.frameBytes.filter((n) => n > MAX_MESSAGE_BYTES)).toHaveLength(1);
    } finally {
      peer.ws.close();
    }
  }
}, 20_000);

test("legacy snapshot metadata stays on part one and has a bounded HTTP recovery path", async () => {
  const board = await create();
  const ids = range(182).map((i) => "old" + i);
  const source = "graph TD\n A" + " ".repeat(48_000);
  await post(board, "append", { id: "seed", elements: ids.map((id) => rect(id + ":A")) });
  for (const count of [91, 182]) {
    for (const id of ids.slice(count - 91, count))
      store.putBlock(board, { id, source, x: 0, y: 0, members: [id + ":A"] }, 1);
    const peer = await session("metadata-" + count);
    try {
      peer.send({ type: "sub", board });
      await until(() => peer.ofType("snapshot").length === 2 || peer.ofType("error").length, "metadata response");
      const parts = peer.ofType("snapshot");
      if (count === 91) {
        expect(parts.map((p) => [p.blocks.length, p.elements.length])).toEqual([
          [count, 0],
          [0, ids.length],
        ]);
        const reader = new Session({ url: engine.url, board, client: { id: "legacy-reader", kind: "web" } });
        try {
          reader.start();
          await until(() => reader.status.state === "live", "legacy metadata synced");
          expect((await post(board, "append", { id: "next", elements: [rect("after")] })).http).toBe(200);
          await until(() => reader.status.rev === 2, "subsequent edit received");
        } finally {
          reader.stop();
        }
      } else {
        expect(parts).toHaveLength(0);
        expect(peer.ofType("error")[0]?.message).toContain("Export via HTTP");
        const exported = await get(board, "export");
        expect(exported.blocks).toHaveLength(count);
      }
    } finally {
      peer.ws.close();
    }
  }
}, 20_000);

/** Load multibyte blocks that leave exactly enough room for the supplied metadata. */
function fillSnapshotMetadata(board: string, extra: Partial<Pick<Snapshot, "files" | "comments">>) {
  const blocks = range(43).map((i) => ({
    id: `diagram${i}`,
    source: i < 42 ? "é".repeat(49_000) : "",
    x: 0,
    y: 0,
    members: [`diagram${i}:node`],
  }));
  const snapshot = {
    type: "snapshot",
    board,
    epoch: store.board(board)!.epoch,
    rev: Number.MAX_SAFE_INTEGER,
    part: Number.MAX_SAFE_INTEGER,
    parts: Number.MAX_SAFE_INTEGER,
    elements: [],
    blocks,
    files: {},
    comments: [],
    ...extra,
  };
  const remaining = MAX_MESSAGE_BYTES - Buffer.byteLength(JSON.stringify(snapshot));
  blocks[42]!.source = "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBe(MAX_MESSAGE_BYTES);
  expect(JSON.stringify(snapshot).length).toBeLessThan(MAX_MESSAGE_BYTES);
  for (const block of blocks) store.putBlock(board, block, 0);
}

test("a discussion write at the UTF-8 metadata limit succeeds and a larger one rolls back", async () => {
  const board = await create();
  const who = { client: "reviewer", actor: { kind: "human" } } as const;
  const thread = {
    id: "topic",
    ids: ["shape"],
    messages: [{ id: "reply", text: "議論", created: 1, links: [], author: who.actor }],
    resolved: false,
    created: 1,
  };
  fillSnapshotMetadata(board, { comments: [thread] });
  const watch = await watcher("watch-discussion", board);
  const peer = { send() {}, close() {} };
  const live = boards.reviewerSubscribe(board, peer);
  try {
    const put = (version: number, text: string, label: string) =>
      live.changeComments(
        {
          version,
          ops: [{ op: "comment.put", thread: { ...thread, messages: [{ ...thread.messages[0]!, text }] } }],
          labels: { shape: label },
        },
        who,
      );
    const initial = await put(0, "議論", "before");
    expect(initial.conflict).toBe(false);
    expect(watch.deltas()).toHaveLength(1);
    const row = store.board(board);
    const receipts = audit(board);
    await expect(put(1, "議論x", "after")).rejects.toThrow("snapshot metadata");
    expect(store.board(board)).toEqual(row);
    expect(comments.read(board)).toEqual(initial.review);
    expect(audit(board)).toEqual(receipts);
    expect(watch.deltas()).toHaveLength(1);

    expect((await put(1, "議", "after")).conflict).toBe(false);
    expect(watch.deltas()).toHaveLength(2);
  } finally {
    boards.reviewerUnsubscribe(board, peer);
    boards.v2Unsubscribe(watch.sub);
  }
});

test("an upload that exceeds the UTF-8 metadata limit leaves the previous file and receipt intact", async () => {
  const board = await create();
  const initial = blobs.put(png(1), "image/png");
  fillSnapshotMetadata(board, { files: { pic: initial } });
  const watch = await watcher("watch-file", board);
  const route = blobRoutes(blobs, boards);
  const upload = (body: Uint8Array<ArrayBuffer>) =>
    route(
      new Request(`http://localhost/b/${board}/files?fileId=pic`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body,
      }),
    );
  try {
    expect((await upload(png(1)))?.status).toBe(200);
    const row = store.board(board);
    const ref = blobs.file(board, "pic");
    const receipts = audit(board);
    const before = db.query("SELECT count(*) AS n FROM blobs").get();
    const result = (await upload(new Uint8Array([...png(2), 0])))!;
    expect(result.status).toBe(413);
    expect(await result.json()).toMatchObject({ success: false, error: expect.stringContaining("snapshot metadata") });
    expect(store.board(board)).toEqual(row);
    expect(blobs.file(board, "pic")).toEqual(ref);
    expect(db.query("SELECT count(*) AS n FROM blobs").get()).toEqual(before);
    expect(audit(board)).toEqual(receipts);
    expect(watch.deltas()).toHaveLength(1);

    expect((await upload(png(2)))?.status).toBe(200);
    expect(blobs.file(board, "pic")?.hash).not.toBe(ref?.hash);
    expect(watch.deltas()).toHaveLength(2);
  } finally {
    boards.v2Unsubscribe(watch.sub);
  }
});

test("a paused TCP reader does not block healthy sockets from receiving an 80 MB snapshot", async () => {
  const board = await create();
  const note = "x".repeat(200_000);
  for (const i of range(8)) {
    const elements = range(50).map((j) => ({ ...rect(`batch${i}-${j}`, j), customData: { note } }));
    expect(await post(board, "append", { id: `batch${i}`, elements })).toMatchObject({ http: 200 });
  }
  const rev = store.board(board)?.rev;
  const slow = createConnection({ host: "127.0.0.1", port: Number(engine.server.url.port) });
  const slowSubscribed = () =>
    boards
      .status()
      .find((b) => b.id === board)
      ?.sessions.some((s) => s.client === "paused-reader");
  const before = boards.metrics.snapshotBytes;
  try {
    const upgraded = new Promise<void>((resolve, reject) => {
      let response = "";
      slow.once("error", reject);
      slow.on("data", function onData(data) {
        response += data.toString();
        if (!response.includes("\r\n\r\n")) return;
        slow.off("data", onData);
        slow.pause();
        if (response.startsWith("HTTP/1.1 101 ")) resolve();
        else reject(new Error(response));
      });
    });
    slow.write(
      `GET /v2 HTTP/1.1\r\nHost: ${engine.server.url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")}\r\n\r\n`,
    );
    await upgraded;
    // The two client messages both fit in a short masked WebSocket frame.
    for (const message of [
      { type: "hello", protocol: 2, client: { id: "paused-reader", kind: "web" } },
      { type: "sub", board },
    ]) {
      const payload = Buffer.from(JSON.stringify(message));
      const mask = Buffer.from(crypto.getRandomValues(new Uint8Array(4)));
      const masked = payload.map((byte, i) => byte ^ mask.readUInt8(i % mask.length));
      slow.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
    }
    await until(slowSubscribed, "paused reader subscribed");
    const slowBytes = boards.metrics.snapshotBytes - before;
    expect(slowBytes).toBeGreaterThan(0);
    expect(slowBytes).toBeLessThan(64 * 1024 * 1024);

    let healthyBytes = 0;
    for (const i of range(2)) {
      const peer = await session(`healthy-reader-${i}`);
      try {
        peer.send({ type: "sub", board });
        peer.send({ type: "ping", t: i });
        await until(
          () => {
            if (peer.ws.readyState !== WebSocket.OPEN) throw new Error("healthy reader closed before pong");
            return peer.ofType("pong")[0];
          },
          "healthy reader finished snapshot",
          20_000,
        );
        const parts = peer.ofType("snapshot");
        expect(parts.map((part) => part.part)).toEqual(range(20, 1));
        expect(parts.every((part) => part.parts === 20 && part.rev === rev)).toBe(true);
        expect(parts.reduce((n, part) => n + part.elements.length, 0)).toBe(400);
        expect(Math.max(...peer.frameBytes)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
        healthyBytes += peer.frameBytes.reduce(
          (n, bytes, index) => n + (peer.inbox[index]?.type === "snapshot" ? bytes : 0),
          0,
        );
      } finally {
        peer.ws.close();
      }
    }
    expect(slowSubscribed()).toBe(true);
    expect(boards.metrics.snapshotBytes - before - healthyBytes).toBeLessThan(64 * 1024 * 1024);
  } finally {
    slow.destroy();
  }
  await until(() => !slowSubscribed(), "paused reader removed");
}, 60_000);

test("overlapping readers share only the same in-flight snapshot revision", async () => {
  const board = await create();
  const reads = spyOn(store, "elements");
  const hold = async () => {
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<IterableIterator<string>>();
    const sub: V2Sub = {
      client: { id: "slow", kind: "web" },
      actor: { kind: "human" },
      send() {},
      sendSnapshot(frames) {
        ready.resolve(frames);
        return gate.promise;
      },
    };
    const done = boards.v2Subscribe(sub, board);
    const frames = await ready.promise;
    return async () => {
      const frame = JSON.parse(frames.next().value);
      gate.resolve();
      await done;
      boards.v2Unsubscribe(sub);
      return frame;
    };
  };
  try {
    const first = await hold();
    const before = reads.mock.calls.length;
    const second = await hold();
    expect(reads.mock.calls.length).toBe(before);
    expect((await first()).elements).toEqual([]);
    const third = await hold();
    expect(reads.mock.calls.length).toBe(before);
    expect((await post(board, "append", { id: "change", elements: [rect("added")] })).http).toBe(200);
    const current = await hold();
    expect((await second()).elements).toEqual([]);
    expect((await third()).elements).toEqual([]);
    expect((await current()).elements).toMatchObject([{ id: "added" }]);
    const after = reads.mock.calls.length;
    await (await hold())();
    expect(reads.mock.calls.length).toBeGreaterThan(after);
  } finally {
    reads.mockRestore();
  }
});
