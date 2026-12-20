// Per-client server undo over protocol v2 (src/sidecar/undo.ts, docs/PROTOCOL-v2.md "Server undo"): undo reverts
// only the requesting client's own edits, undoGroup steps, redo and its clearing, the depth cap, the cap gate, the
// deltas and history messages it sends, and the revision order with undos mixed into concurrent writes.
import { afterAll, expect, test } from "bun:test";
import { prepareElements } from "../src/board/editor-scene.ts";
import { MAX_OPS } from "../src/core/tx.ts";
import { complete } from "../src/core/ingest.ts";
import {
  type CanonicalElement,
  type HistorySkip,
  MAX_MESSAGE_BYTES,
  type ServerMessage,
  serverMessageProblems,
} from "../src/protocol/index.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { UNDO_DEPTH } from "../src/sidecar/undo.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const { boards, url, stop } = startEngine();
afterAll(stop);

type Msg = ServerMessage & Record<string, unknown>;
type History = Extract<ServerMessage, { type: "history" }>;

async function session(id: string, caps: string[] = ["server-undo"]) {
  const ws = new WebSocket(url);
  const inbox: Msg[] = [];
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  await until(() => ws.readyState === WebSocket.OPEN, "open");
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  /** The first message matching `pred` after index `from`. */
  const next = (pred: (m: Msg) => boolean, what: string, from = 0) => until(() => inbox.slice(from).find(pred), what);
  send({ type: "hello", protocol: 2, client: { id, kind: "herdr", name: id }, caps });
  const welcome = await next((m) => m.type === "welcome", "welcome");
  const c = { id, ws, inbox, send, next, welcome };
  return c;
}
type Client = Awaited<ReturnType<typeof session>>;

async function subscribe(c: Client, board: string) {
  const mark = c.inbox.length;
  c.send({ type: "sub", create: true, board });
  const first = await c.next((m) => m.type === "snapshot" && m.board === board, "snapshot", mark);
  await until(
    () => c.inbox.slice(mark).filter((m) => m.type === "snapshot" && m.board === board).length === first.parts,
    "parts",
  );
  if ((c.welcome.caps as string[]).includes("server-undo"))
    await c.next((m) => m.type === "history" && m.board === board, "subscription history", mark);
  return first as Extract<ServerMessage, { type: "snapshot" }>;
}

let seq = 0;
/** Sends a tx and waits for its ack (and, for server-undo clients, the history after it). */
async function tx(c: Client, board: string, ops: unknown[], extra: Record<string, unknown> = {}) {
  const id = `${c.id}-${++seq}`;
  const mark = c.inbox.length;
  c.send({ type: "tx", board, id, ops, ...extra });
  const ack = await c.next((m) => (m.type === "ack" || m.type === "nack") && m.id === id, `ack ${id}`, mark);
  expect(ack.type).toBe("ack");
  if ((c.welcome.caps as string[]).length) await c.next((m) => m.type === "history", `history after ${id}`, mark);
  return ack;
}

/** Sends a history request and waits for its reply. */
async function step(c: Client, board: string, direction: HistorySkip["direction"], guard?: string) {
  const mark = c.inbox.length;
  c.send(guard === undefined ? { type: direction, board } : { type: "history.skip", board, direction, guard });
  const history = (await c.next(
    (m) => m.type === "history" && m.board === board,
    `${direction} history`,
    mark,
  )) as History;
  return { history, after: c.inbox.slice(mark) };
}

function skipGuard(history: History): string {
  if (!history.skip) throw new Error("Expected a history skip guard");
  return history.skip.guard;
}

const create = (id: string, x = 0) => ({ op: "create", element: rect(id, x) });
const set = (id: string, fields: Record<string, unknown>) => ({ op: "set", id, fields });
const stored = (board: string, id: string) => boards.read(board).canon.element(board, id)?.element;
const largeNote = "é".repeat(1_100_000);
const setNote = (id: string, note: string) => set(id, { customData: { note } });

async function writeOversizedGroup(a: Client, b: Client, board: string, direction: HistorySkip["direction"]) {
  await tx(b, board, [create("one"), create("two")]);
  if (direction === "undo") {
    for (const id of ["one", "two"]) await tx(b, board, [setNote(id, largeNote)]);
  }
  for (const id of ["one", "two"])
    await tx(a, board, [setNote(id, direction === "undo" ? "small" : largeNote)], { undoGroup: "group" });
}

test("hello grants server-undo only to clients that ask; others' undo, redo and skip are ignored", async () => {
  const a = await session("cap-a");
  expect(a.welcome.caps).toEqual(["server-undo"]);
  const n = await session("cap-none", ["paints"]);
  expect(n.welcome.caps).toEqual([]);
  await subscribe(a, "cap");
  await subscribe(n, "cap");
  const ack = await tx(n, "cap", [create("n1")]);
  const mark = n.inbox.length;
  n.send({ type: "undo", board: "cap" });
  n.send({ type: "redo", board: "cap" });
  n.send({ type: "history.skip", board: "cap", direction: "undo", guard: "unused" });
  n.send({ type: "ping", t: 1 });
  await n.next((m) => m.type === "pong", "pong", mark);
  // No history, no delta, nothing undone: the tx stays.
  expect(n.inbox.some((m) => m.type === "history")).toBe(false);
  expect(n.inbox.slice(mark).filter((m) => m.type !== "pong")).toEqual([]);
  expect(stored("cap", "n1")?.isDeleted).toBe(false);
  expect(boards.revision("cap")!.rev).toBe(ack.rev as number);
  // A server-undo client cannot undo another client's edit either: it has nothing on its own stack.
  const { history, after } = await step(a, "cap", "undo");
  expect(history).toMatchObject({ canUndo: false, canRedo: false });
  expect(after.filter((m) => m.type === "delta")).toEqual([]);
  expect(stored("cap", "n1")?.isDeleted).toBe(false);
});

test("undo reverts only that client's own edits; other clients' fields and elements survive", async () => {
  const a = await session("two-a");
  const b = await session("two-b");
  await subscribe(a, "two");
  await subscribe(b, "two");
  await tx(a, "two", [create("ra"), create("ra2"), create("ra3")]);
  await tx(b, "two", [create("rb")]);
  // Same element, different fields: A moves it, B resizes it.
  await tx(a, "two", [set("ra", { x: 50 })]);
  await tx(b, "two", [set("ra", { width: 70 }), set("rb", { x: 5 })]);

  let r = await step(a, "two", "undo");
  expect(r.history).toMatchObject({ canUndo: true, canRedo: true });
  expect(stored("two", "ra")).toMatchObject({ x: 0, width: 70, isDeleted: false });
  expect(stored("two", "rb")).toMatchObject({ x: 5, isDeleted: false });

  // B now sets the field A set before: A's undo of that field leaves B's value alone.
  await tx(a, "two", [set("ra2", { x: 11, y: 12 })]);
  await tx(b, "two", [set("ra2", { x: 99 })]);
  r = await step(a, "two", "undo");
  expect(stored("two", "ra2")).toMatchObject({ x: 99, y: 0 });

  // A step on two elements, one of which B has since deleted: that op is dropped, the rest applies.
  await tx(a, "two", [set("ra2", { y: 30 }), set("rb", { y: 40 })]);
  await tx(b, "two", [{ op: "delete", ids: ["rb"] }]);
  r = await step(a, "two", "undo");
  expect(stored("two", "ra2")).toMatchObject({ y: 0 });
  expect(stored("two", "rb")).toMatchObject({ isDeleted: true, y: 40 });

  // A's create of ra, ra2 and ra3: undoing a create deletes the element even though B has changed ra and ra2
  // since (later arrival wins, decision eng-2xt.19.16); those two are reported as the conflict.
  r = await step(a, "two", "undo");
  expect(r.history).toMatchObject({ canUndo: false });
  expect([...(r.history.conflict as string[])].sort()).toEqual(["ra", "ra2"]);
  expect(stored("two", "ra")).toMatchObject({ isDeleted: true, width: 70 });
  expect(stored("two", "ra2")).toMatchObject({ isDeleted: true, x: 99 });
  expect(stored("two", "ra3")?.isDeleted).toBe(true);
  // Redo brings all three back; a step with no conflict reports none.
  r = await step(a, "two", "redo");
  expect(r.history).not.toHaveProperty("conflict");
  expect(stored("two", "ra")).toMatchObject({ isDeleted: false, width: 70 });
  // B's own history is untouched by A's undos.
  r = await step(b, "two", "undo");
  expect(r.history).toMatchObject({ canUndo: true, canRedo: true });
  expect(stored("two", "rb")?.isDeleted).toBe(false);
});

test("undo of a create, a set and a delete, then redo of each", async () => {
  const a = await session("csd");
  await subscribe(a, "csd");
  await tx(a, "csd", [create("e", 3)]);
  await tx(a, "csd", [set("e", { x: 40, strokeColor: "#ff0000" })]);
  await tx(a, "csd", [{ op: "delete", ids: ["e"] }]);
  expect(stored("csd", "e")?.isDeleted).toBe(true);

  await step(a, "csd", "undo");
  expect(stored("csd", "e")).toMatchObject({ isDeleted: false, x: 40, strokeColor: "#ff0000" });
  await step(a, "csd", "undo");
  expect(stored("csd", "e")).toMatchObject({ isDeleted: false, x: 3, strokeColor: rect("e").strokeColor });
  const r = await step(a, "csd", "undo");
  expect(r.history).toMatchObject({ canUndo: false, canRedo: true });
  expect(stored("csd", "e")?.isDeleted).toBe(true);
  // Shorthand reads follow the committed deletion.
  expect(
    boards
      .read("csd")
      .shorthandElements()
      .some((e) => e.id === "e"),
  ).toBe(false);

  await step(a, "csd", "redo");
  expect(stored("csd", "e")).toMatchObject({ isDeleted: false, x: 3 });
  expect(
    boards
      .read("csd")
      .shorthandElements()
      .some((e) => e.id === "e"),
  ).toBe(true);
  await step(a, "csd", "redo");
  expect(stored("csd", "e")).toMatchObject({ x: 40, strokeColor: "#ff0000" });
  const last = await step(a, "csd", "redo");
  expect(last.history).toMatchObject({ canUndo: true, canRedo: false });
  expect(stored("csd", "e")?.isDeleted).toBe(true);
  // Nothing left to redo: history only, no transaction.
  const rev = boards.revision("csd")!.rev;
  const none = await step(a, "csd", "redo");
  expect(none.after.filter((m) => m.type === "delta")).toEqual([]);
  expect(boards.revision("csd")!.rev).toBe(rev);
});

test("undoGroup makes one step; a new tx clears redo; blocks undo too", async () => {
  const a = await session("grp");
  await subscribe(a, "grp");
  await tx(a, "grp", [create("g")], { undoGroup: "drag" });
  await tx(a, "grp", [set("g", { x: 5 })], { undoGroup: "drag" });
  await tx(a, "grp", [set("g", { x: 9 })], { undoGroup: "drag" });
  await tx(a, "grp", [set("g", { width: 99 })]);
  await tx(a, "grp", [set("g", { height: 77 })], { undoGroup: "drag" }); // not consecutive: its own step

  await step(a, "grp", "undo");
  expect(stored("grp", "g")).toMatchObject({ height: 20, width: 99 });
  await step(a, "grp", "undo");
  expect(stored("grp", "g")).toMatchObject({ width: 20, x: 9 });
  let r = await step(a, "grp", "undo");
  expect(r.history).toMatchObject({ canUndo: false, canRedo: true });
  expect(stored("grp", "g")?.isDeleted).toBe(true);
  // One delta for the whole group.
  expect(r.after.filter((m) => m.type === "delta")).toHaveLength(1);

  r = await step(a, "grp", "redo");
  expect(stored("grp", "g")).toMatchObject({ isDeleted: false, x: 9, width: 20 });
  expect(r.history).toMatchObject({ canUndo: true, canRedo: true });

  // A new transaction clears the redo stack.
  await tx(a, "grp", [set("g", { y: 1 })]);
  expect(a.inbox.at(-1)).toMatchObject({ type: "history", canUndo: true, canRedo: false });
  r = await step(a, "grp", "redo");
  expect(r.after.filter((m) => m.type === "delta")).toEqual([]);
  expect(stored("grp", "g")).toMatchObject({ width: 20, y: 1 });

  // Blocks: put, replace, delete, each undone to the previous one.
  const block = (source: string) => ({ id: "blk", source, x: 0, y: 0, members: ["blk:g"] });
  await tx(a, "grp", [{ op: "block.put", block: block("graph TD; A-->B") }]);
  await tx(a, "grp", [{ op: "block.put", block: block("graph TD; A-->C") }]);
  await tx(a, "grp", [
    { op: "block.delete", id: "blk" },
    { op: "snapshot.save", name: "s1" },
  ]);
  const blk = () =>
    boards
      .read("grp")
      .canon.blocks("grp")
      .find((b) => b.id === "blk");
  expect(blk()).toBeUndefined();
  await step(a, "grp", "undo");
  expect(blk()?.source).toBe("graph TD; A-->C");
  await step(a, "grp", "undo");
  expect(blk()?.source).toBe("graph TD; A-->B");
  await step(a, "grp", "undo");
  expect(blk()).toBeUndefined();
});

test("an undo over the operation limit can be skipped with a guard for the current stacks", async () => {
  const board = "group-op-limit";
  const a = await session(board);
  const b = await session(`${board}-peer`, []);
  try {
    await subscribe(a, board);
    await subscribe(b, board);
    await tx(a, board, [create("old")]);
    const group = { undoGroup: "batch" };
    await tx(
      a,
      board,
      Array.from({ length: MAX_OPS }, (_, i) => create(`item-${i}`)),
      group,
    );
    await tx(a, board, [create("last")], group);
    await tx(a, board, [set("old", { x: 1 })]);
    await step(a, board, "undo");
    const peer = await tx(b, board, [set("old", { x: 2 })]);
    await a.next((m) => m.type === "delta" && m.rev === peer.rev, "peer delta");
    const before = boards.revision(board);
    const { history, after } = await step(a, board, "undo");
    expect(after.map((m) => m.type)).toEqual(["history"]);
    expect(history).toMatchObject({ canUndo: true, canRedo: true, error: expect.stringContaining(`${MAX_OPS} ops`) });
    expect(history.skip).toMatchObject({ direction: "undo", guard: expect.any(String) });
    expect(boards.revision(board)).toEqual(before);
    expect(boards.info(board).elements).toBe(MAX_OPS + 2);

    // All redo ops are owned by the peer now. Consuming the redo changes history at the same revision.
    const redo = await step(a, board, "redo");
    expect(redo.after.map((m) => m.type)).toEqual(["history"]);
    expect(redo.history).toEqual({ type: "history", board, canUndo: true, canRedo: false });
    expect(boards.revision(board)).toEqual(before);
    const stale = await step(a, board, "undo", skipGuard(history));
    expect(stale.history).toMatchObject({ canUndo: true, canRedo: false, error: expect.any(String) });
    const retried = await step(a, board, "undo");
    expect(retried.history.error).toContain(`${MAX_OPS} ops`);
    const skipped = await step(a, board, "undo", skipGuard(retried.history));
    expect(skipped.after.map((m) => m.type)).toEqual(["history"]);
    expect(skipped.history).toEqual({ type: "history", board, canUndo: true, canRedo: false });
    expect(boards.revision(board)).toEqual(before);
    expect(boards.info(board).elements).toBe(MAX_OPS + 2);
    await step(a, board, "undo");
    expect(stored(board, "old")?.isDeleted).toBe(true);
    expect(stored(board, "last")?.isDeleted).toBe(false);
  } finally {
    a.ws.close();
    b.ws.close();
  }
});

test.each(["undo", "redo"] as const)(
  "oversized grouped %s stays retryable after a peer edit",
  async (direction) => {
    const board = `limit-${direction}`;
    const a = await session(`a-${board}`);
    const b = await session(`b-${board}`, []);
    expect(largeNote.length * 2).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(Buffer.byteLength(largeNote) * 2).toBeGreaterThan(MAX_MESSAGE_BYTES);
    try {
      await subscribe(a, board);
      await subscribe(b, board);
      await writeOversizedGroup(a, b, board, direction);
      if (direction === "redo") await step(a, board, "undo");

      const row = boards.revision(board)!;
      // Drain the writer's deltas before verifying that the rejected step publishes nothing.
      await b.next((m) => m.type === "delta" && m.rev === row.rev, "last committed delta");
      const store = boards.read(board).canon;
      const receipts = store.audit(board, 0, 20).map((t) => t.txId);
      const storedBefore = [store.element(board, "one"), store.element(board, "two")];
      const mark = b.inbox.length;
      const rejected = await step(a, board, direction);
      expect(rejected.after.map((m) => m.type)).toEqual(["history"]);
      expect(serverMessageProblems(rejected.history)).toEqual([]);
      expect(rejected.history).toMatchObject({
        canUndo: direction === "undo",
        canRedo: direction === "redo",
        error: expect.stringContaining(`${MAX_MESSAGE_BYTES} bytes`),
      });
      expect(rejected.history.skip).toMatchObject({ direction, guard: expect.any(String) });
      expect(boards.revision(board)).toEqual(row);
      expect(store.audit(board, 0, 20).map((t) => t.txId)).toEqual(receipts);
      expect([store.element(board, "one"), store.element(board, "two")]).toEqual(storedBefore);
      b.send({ type: "ping", t: 1 });
      await b.next((m) => m.type === "pong", "peer pong", mark);
      expect(b.inbox.slice(mark).map((m) => m.type)).toEqual(["pong"]);

      // Once a later writer owns one field, the retained step may revert the other within the limit.
      await tx(b, board, [setNote("one", "peer")]);
      await a.next((m) => m.type === "delta" && m.rev === row.rev + 1, "peer delta");
      const stale = await step(a, board, direction, skipGuard(rejected.history));
      expect(stale.after.map((m) => m.type)).toEqual(["history"]);
      expect(stale.history).toMatchObject({
        canUndo: direction === "undo",
        canRedo: direction === "redo",
        error: expect.any(String),
      });
      expect(stale.history).not.toHaveProperty("skip");
      const retried = await step(a, board, direction);
      expect(retried.history).not.toHaveProperty("error");
      expect(retried.after.map((m) => m.type)).toEqual(["delta", "history"]);
      expect(stored(board, "one")?.customData).toEqual({ note: "peer" });
      expect(stored(board, "two")?.customData).toEqual({ note: largeNote });
    } finally {
      a.ws.close();
      b.ws.close();
    }
  },
);

test.each(["undo", "redo"] as const)(
  "skipping oversized %s exposes the next small step without changing the board",
  async (direction) => {
    const board = `skip-${direction}`;
    const a = await session(`${board}-a`);
    const b = await session(`${board}-b`);
    const other = `${board}-other`;
    const opposite = direction === "undo" ? "redo" : "undo";
    try {
      await subscribe(a, board);
      await subscribe(b, board);
      await subscribe(a, other);
      await tx(a, other, [create("other")]);
      await tx(a, board, [create("old")]);
      await writeOversizedGroup(a, b, board, direction);
      await tx(a, board, [create("new")]);
      if (direction === "redo") {
        for (let i = 0; i < 3; i++) expect((await step(a, board, "undo")).history.error).toBeUndefined();
      }
      await step(a, board, direction);
      const row = boards.revision(board);
      if (!row) throw new Error("Expected a committed board");
      await b.next((m) => m.type === "delta" && m.rev === row.rev, "last committed delta");
      const mark = b.inbox.length;
      const store = boards.read(board).canon;
      const before = store.elements(board);
      const audit = store.audit(board, 0, 20);
      const rejected = await step(a, board, direction);
      expect(rejected.history).toMatchObject({
        canUndo: true,
        canRedo: true,
        error: expect.stringContaining(`${MAX_MESSAGE_BYTES} bytes`),
      });
      const guard = skipGuard(rejected.history);
      for (const attempt of [
        await step(a, board, opposite, guard),
        await step(a, other, direction, guard),
        await step(b, board, direction, guard),
      ]) {
        expect(attempt.after.map((m) => m.type)).toEqual(["history"]);
        expect(attempt.history.error).toBeDefined();
        expect(attempt.history.skip).toBeUndefined();
      }

      const skipped = await step(a, board, direction, guard);
      expect(skipped.after.map((m) => m.type)).toEqual(["history"]);
      expect(skipped.history).toEqual({ type: "history", board, canUndo: true, canRedo: true });
      const replay = await step(a, board, direction, guard);
      expect(replay.history).toMatchObject({ canUndo: true, canRedo: true, error: expect.any(String) });
      expect(boards.revision(board)).toEqual(row);
      expect(store.elements(board)).toEqual(before);
      expect(store.audit(board, 0, 20)).toEqual(audit);
      expect(stored(other, "other")?.isDeleted).toBe(false);
      b.send({ type: "ping" });
      await b.next((m) => m.type === "pong", "peer pong", mark);
      expect(b.inbox.slice(mark).map((m) => m.type)).toEqual(["history", "pong"]);

      const next = await step(a, board, direction);
      expect(next.history).toEqual({
        type: "history",
        board,
        canUndo: direction === "redo",
        canRedo: direction === "undo",
      });
      expect(next.after.map((m) => m.type)).toEqual(["delta", "history"]);
      expect(stored(board, direction === "undo" ? "old" : "new")?.isDeleted).toBe(direction === "undo");
    } finally {
      a.ws.close();
      b.ws.close();
    }
  },
);

test(`the undo stack keeps the last ${UNDO_DEPTH} steps`, async () => {
  const a = await session("deep");
  await subscribe(a, "deep");
  await tx(a, "deep", [create("d")]);
  const extra = 5;
  for (let i = 1; i < UNDO_DEPTH + extra; i++) await tx(a, "deep", [set("d", { x: i })]);
  const mark = a.inbox.length;
  for (let i = 0; i < UNDO_DEPTH + 3; i++) a.send({ type: "undo", board: "deep" });
  await until(() => a.inbox.slice(mark).filter((m) => m.type === "history").length === UNDO_DEPTH + 3, "histories");
  const histories = a.inbox.slice(mark).filter((m) => m.type === "history");
  expect(histories[UNDO_DEPTH - 2]).toMatchObject({ canUndo: true });
  expect(histories[UNDO_DEPTH - 1]).toMatchObject({ canUndo: false, canRedo: true });
  expect(a.inbox.slice(mark).filter((m) => m.type === "delta")).toHaveLength(UNDO_DEPTH);
  // The oldest steps (the create and the first sets) were dropped.
  expect(stored("deep", "d")).toMatchObject({ isDeleted: false, x: extra - 1 });
});

test("undo publishes a delta to everyone, the requester included, then history to the requester", async () => {
  const a = await session("pub-a");
  const b = await session("pub-b");
  const v = await session("pub-v", []);
  for (const c of [a, b, v]) await subscribe(c, "pub");
  const ack = await tx(a, "pub", [create("p")]);
  // After its own tx a server-undo client gets ack, then history; the others get a delta and no history.
  const afterTx = a.inbox.slice(a.inbox.findIndex((m) => m.type === "ack" && m.id === ack.id));
  expect(afterTx.map((m) => m.type)).toEqual(["ack", "history"]);
  expect(afterTx[1]).toMatchObject({ board: "pub", canUndo: true, canRedo: false });
  await b.next((m) => m.type === "delta" && m.rev === ack.rev, "b delta");
  expect(b.inbox.filter((m) => m.type === "history")).toHaveLength(1); // subscription only

  const marks = [a, b, v].map((c) => c.inbox.length);
  const r = await step(a, "pub", "undo");
  expect(r.after.map((m) => m.type)).toEqual(["delta", "history"]);
  const delta = r.after[0] as Msg;
  expect(delta).toMatchObject({
    board: "pub",
    rev: (ack.rev as number) + 1,
    from: ack.rev,
    tx: { client: "pub-a", actor: { kind: "human", name: "pub-a" } },
  });
  expect((delta.tx as { id: string }).id).not.toBe(ack.id);
  expect((delta.elements as CanonicalElement[])[0]).toMatchObject({ id: "p", isDeleted: true });
  expect(r.history).toMatchObject({ board: "pub", canUndo: false, canRedo: true });
  for (const [i, c] of [b, v].entries()) {
    const got = await c.next((m) => m.type === "delta" && m.rev === delta.rev, "undo delta", marks[i + 1]);
    expect(got.tx).toEqual(delta.tx);
    expect(c.inbox.slice(marks[i + 1]).some((m) => m.type === "history")).toBe(false);
  }
  // Undo for a board the session is not subscribed to closes it, like a tx.
  a.send({ type: "undo", board: "elsewhere" });
  expect(await a.next((m) => m.type === "error", "not subscribed")).toMatchObject({ code: "not_subscribed" });
});

test("a reconnecting client keeps its stack (per board and client id)", async () => {
  const a = await session("again");
  await subscribe(a, "again");
  await tx(a, "again", [create("k")]);
  a.ws.close();
  const a2 = await session("again");
  await subscribe(a2, "again");
  const r = await step(a2, "again", "undo");
  expect(r.history).toMatchObject({ canUndo: false, canRedo: true });
  expect(stored("again", "k")?.isDeleted).toBe(true);
});

test("revision order holds with undos mixed into concurrent writes", async () => {
  const a = await session("ord-a");
  const b = await session("ord-b");
  const snapA = await subscribe(a, "ord");
  const snapB = await subscribe(b, "ord");
  const n = 20;
  for (let i = 0; i < n; i++) {
    a.send({ type: "tx", board: "ord", id: `oa${i}`, ops: [create(`oa${i}`, i)] });
    b.send({ type: "tx", board: "ord", id: `ob${i}`, ops: [create(`ob${i}`, i)] });
    if (i % 2) a.send({ type: "undo", board: "ord" });
    if (i % 3) b.send({ type: "undo", board: "ord" });
    if (i % 4 === 0) a.send({ type: "redo", board: "ord" });
  }
  const final = () => boards.revision("ord")!.rev;
  const live = (c: Client) => c.inbox.filter((m) => m.board === "ord" && (m.type === "ack" || m.type === "delta"));
  for (const c of [a, b]) await until(() => live(c).at(-1)?.rev === final() && live(c).length > 2 * n, "caught up");
  await Bun.sleep(50);
  for (const [c, snap] of [
    [a, snapA],
    [b, snapB],
  ] as const) {
    let rev = snap.rev;
    for (const m of live(c)) {
      const from = m.type === "delta" ? (m.from as number) : (m.rev as number) - 1;
      expect(from).toBe(rev);
      rev = m.rev as number;
    }
    expect(rev).toBe(final());
    // Every revision exactly once: all 2n transactions plus every undo or redo that changed something.
    expect(live(c)).toHaveLength(final() - snap.rev);
  }
});

test("undo of a field removal puts the field back; redo removes it again", async () => {
  const reg = new Registry((raw) => prepareElements(raw));
  const sub = {
    client: { id: "undo-unset", kind: "web" },
    actor: { kind: "human" },
    caps: ["server-undo"],
    send: () => {},
  };
  await reg.v2Subscribe(sub, "unset-undo", undefined, true);
  const el = {
    ...(complete({ id: "u", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1) as object),
    customData: { k: 1 },
  };
  await reg.v2Transact(sub, {
    type: "tx",
    board: "unset-undo",
    id: "c",
    ops: [{ op: "create", element: el as never }],
  });
  await reg.v2Transact(sub, {
    type: "tx",
    board: "unset-undo",
    id: "s",
    ops: [{ op: "set", id: "u", fields: {}, unset: ["customData"] }],
  });
  const stored = () => reg.read("unset-undo").canon.element("unset-undo", "u")?.element;
  expect(stored()).not.toHaveProperty("customData");
  await reg.v2Undo(sub, "unset-undo", "undo");
  expect(stored()?.customData).toEqual({ k: 1 });
  await reg.v2Undo(sub, "unset-undo", "redo");
  expect(stored()).not.toHaveProperty("customData");
});

test("same client receives authoritative empty history after idle eviction", async () => {
  const id = "idle-history";
  const a = await session(id);
  await subscribe(a, id);
  await tx(a, id, [create("keep")]);
  a.ws.close();
  await until(() => boards.status().every((board) => board.id !== id), "socket released");
  boards.expireUndo(Date.now() + 16 * 60_000);
  const b = await session(id);
  try {
    const snapshot = await subscribe(b, id);
    expect(snapshot.elements.some((e) => e.id === "keep")).toBe(true);
    await until(() => b.inbox.some((m) => m.type === "history"), "history after subscribe", 1000);
    expect(b.inbox.find((m) => m.type === "history")).toMatchObject({ canUndo: false, canRedo: false });
    expect((await step(b, id, "undo")).after.some((m) => m.type === "delta")).toBe(false);
    expect(stored(id, "keep")?.isDeleted).toBe(false);
  } finally {
    b.ws.close();
  }
});

test("reconnect keeps undo, and intervening agent-only commits protect another writer's tombstone", async () => {
  const id = "undo-reconnect";
  const a = await session(id);
  await subscribe(a, id);
  await tx(a, id, [create("mine"), create("theirs")]);
  await tx(a, id, [{ op: "delete", ids: ["mine", "theirs"] }]);
  a.ws.close();
  const idle = () => boards.status().every((board) => board.id !== id);
  await until(idle, "socket released");

  const other = { client: "other-agent", actor: { kind: "agent" } };
  for (const op of ["restore", "delete"] as const) {
    expect(
      await boards.agentTx(other, { type: "tx", board: id, id: op, ops: [{ op, ids: ["theirs"] }] }, false),
    ).toMatchObject({ type: "ack" });
    expect(idle()).toBe(true);
  }

  const b = await session(id);
  try {
    await subscribe(b, id);
    expect(await b.next((m) => m.type === "history", "reconnect history")).toMatchObject({
      canUndo: true,
      canRedo: false,
    });
    const undo = await step(b, id, "undo");
    expect(undo.after.filter((m) => m.type === "delta")).toMatchObject([{ elements: [{ id: "mine" }] }]);
    expect(stored(id, "mine")?.isDeleted).toBe(false);
    expect(stored(id, "theirs")?.isDeleted).toBe(true);
  } finally {
    b.ws.close();
  }
});

test("undo expires only while idle and archive drops disconnected history immediately", async () => {
  const reg = new Registry(prepareElements);
  const sub = {
    client: { id: "undo-lifecycle", kind: "web" },
    actor: { kind: "human" },
    caps: ["server-undo"],
    send() {},
  };
  const board = "undo-lifecycle";
  await reg.v2Subscribe(sub, board, undefined, true);
  const submit = (id: string) =>
    reg.v2Transact(sub, { type: "tx", board, id, ops: [{ op: "create", element: rect(id) }] });
  await submit("keep");

  const future = Date.now() + 16 * 60_000;
  reg.expireUndo(future);
  expect(reg.v2History(sub, board)).toMatchObject({ canUndo: true });
  reg.v2Unsubscribe(sub, board);
  expect(reg.status()).toEqual([]);
  reg.expireUndo(future);
  expect(reg.v2History(sub, board)).toMatchObject({ canUndo: false, canRedo: false });

  await reg.v2Subscribe(sub, board);
  await submit("another");
  reg.v2Unsubscribe(sub, board);
  expect(reg.v2History(sub, board)).toMatchObject({ canUndo: true });
  await reg.lifecycle(board, "archive");
  await reg.lifecycle(board, "restore");
  await reg.v2Subscribe(sub, board);
  expect(reg.v2History(sub, board)).toMatchObject({ canUndo: false, canRedo: false });
  expect(reg.read(board).shorthandElements()).toHaveLength(2);
});
