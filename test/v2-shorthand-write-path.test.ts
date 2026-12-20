import { expect, spyOn, test } from "bun:test";
import { Board } from "../src/board/store.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { agentApi } from "../src/sidecar/agent-api.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";

const client = (id: string): V2Sub & { received: unknown[] } => {
  const received: unknown[] = [];
  return { client: { id, kind: "web" }, actor: { kind: "human" }, send: (d) => received.push(JSON.parse(d)), received };
};
const rect = { type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
const me = { client: "test-agent", actor: { kind: "agent", name: "tester" } };

const edit = (boards: Registry, board: string, job: (draft: Board) => void, id: string = crypto.randomUUID()) =>
  boards.agentTx(me, { type: "tx", board, id, ops: [] }, false, async (draft) => {
    job(draft);
  });

test("a reconnect during shorthand conversion reuses the queue and receives its commit", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let gated = false;
  const boards = new Registry(async (raw) => {
    if (gated) {
      started.resolve();
      await release.promise;
    }
    return prepareElements(raw);
  });
  const board = "race";
  const editor = client("editor");
  await boards.v2Subscribe(editor, board, undefined, true);
  expect(await edit(boards, board, (b) => b.create({ id: "x", ...rect }))).toMatchObject({ type: "ack", rev: 1 });
  expect(editor.received.at(-1)).toMatchObject({ type: "delta", rev: 1, tx: me });

  gated = true;
  const shorthand = edit(boards, board, (b) => b.update("x", { y: 50 }));
  await started.promise;
  boards.v2Unsubscribe(editor, board);
  expect(boards.status()).toMatchObject([{ id: board, viewers: 0, rev: 1 }]);
  const next = client("next");
  await boards.v2Subscribe(next, board);
  expect(next.received[0]).toMatchObject({ type: "snapshot", rev: 1 });
  const socket = boards.v2Transact(next, {
    type: "tx",
    board,
    id: "t-x",
    ops: [{ op: "set", id: "x", fields: { x: 99 } }],
  });
  const before = boards.revision(board)?.rev;
  release.resolve();
  expect(before).toBe(1);
  expect(await shorthand).toMatchObject({ type: "ack", rev: 2 });
  expect(await socket).toMatchObject({ type: "ack", rev: 3 });
  expect(next.received.at(-1)).toMatchObject({ type: "delta", from: 1, rev: 2, elements: [{ id: "x", y: 50 }] });
  expect(editor.received.at(-1)).toMatchObject({ rev: 1 });
  boards.v2Unsubscribe(next, board);
  expect(boards.status()).toEqual([]);
  expect(boards.read(board).canon.element(board, "x")?.element).toMatchObject({ x: 99, y: 50 });
  expect(boards.read(board).shorthandElement("x")).toMatchObject({ x: 99, y: 50 });
});

test("a failed shorthand conversion leaves the canonical store and shorthand reads intact", async () => {
  let fail = false;
  const boards = new Registry((raw) => {
    if (fail) throw new Error("converter broke");
    return prepareElements(raw);
  });
  const board = "bad";
  await boards.lifecycle(board, "create");
  expect(await edit(boards, board, (b) => b.create({ id: "keep", ...rect }))).toMatchObject({ type: "ack", rev: 1 });
  expect(boards.status()).toEqual([]);
  fail = true;
  await expect(edit(boards, board, (b) => b.create({ id: "new", ...rect }))).rejects.toThrow("converter broke");
  expect(boards.revision(board)?.rev).toBe(1);
  expect(boards.status()).toEqual([]);
  expect(
    boards
      .read(board)
      .shorthandElements()
      .map((e) => e.id),
  ).toEqual(["keep"]);
  expect(boards.read(board).canon.element(board, "new")).toBeNull();
  fail = false;
  expect(await edit(boards, board, (b) => b.create({ id: "new", ...rect }))).toMatchObject({ type: "ack", rev: 2 });
});

test("nonfinite shorthand coordinates fail before conversion or commit", async () => {
  let sdkCalls = 0;
  const boards = new Registry((raw) => {
    sdkCalls++;
    return prepareElements(raw);
  });
  const board = "one-bad";
  await boards.lifecycle(board, "create");
  await expect(
    edit(boards, board, (b) => {
      b.create({ id: "fine", ...rect });
      b.elements.set("broken", { id: "broken", ...rect, x: Number.NaN });
    }),
  ).rejects.toThrow("broken.x must be finite");
  expect(sdkCalls).toBe(0);
  expect(boards.revision(board)?.rev).toBe(0);
  expect(boards.read(board).shorthandElements()).toEqual([]);
});

test("web edits and shorthand reads never build a Board, and only fresh shorthand requests read the queued scene", async () => {
  const load = spyOn(Board.prototype, "load");
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const readScene = spyOn(store, "liveElements");
  try {
    const boards = new Registry(prepareElements, () => {}, { store });
    const board = "fresh-draft";
    const editor = client("editor");
    await boards.lifecycle(board, "create");
    await boards.v2Subscribe(editor, board);
    await boards.v2Transact(editor, {
      type: "tx",
      board,
      id: "web-create",
      ops: [{ op: "create", element: complete({ ...rect, id: "x", index: "a0" }, 1) }],
    });
    expect(load).not.toHaveBeenCalled();
    expect(readScene).not.toHaveBeenCalled();
    const web = boards.v2Transact(editor, {
      type: "tx",
      board,
      id: "web-move",
      ops: [{ op: "set", id: "x", fields: { x: 99 } }],
    });
    const ifEpoch = boards.revision(board)?.epoch;
    const update = (id: string, ifRev: number) =>
      agentApi(
        boards,
        new Request(`http://localhost/v2/boards/${board}/update`, {
          method: "POST",
          body: JSON.stringify({ id, ifEpoch, ifRev, target: "x", fields: { y: 7 } }),
        }),
        board,
        "update",
      );
    const shorthand = update("edit", 2);
    expect(await web).toMatchObject({ type: "ack", rev: 2 });
    expect(await (await shorthand).json()).toMatchObject({ rev: 3, elements: [{ id: "x", x: 99, y: 7 }] });
    expect(load).toHaveBeenCalledTimes(1);
    expect(readScene).toHaveBeenCalledTimes(1);

    expect(await (await update("edit", 2)).json()).toMatchObject({ rev: 3, duplicate: true });
    expect((await update("stale", 2)).status).toBe(409);
    expect(load).toHaveBeenCalledTimes(1);
    expect(readScene).toHaveBeenCalledTimes(1);

    const describe = await agentApi(
      boards,
      new Request(`http://localhost/v2/boards/${board}/describe`),
      board,
      "describe",
    );
    expect(await describe.json()).toMatchObject({ elements: [{ id: "x", x: 99, y: 7 }] });
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    readScene.mockRestore();
    load.mockRestore();
    db.close();
  }
});

test("a mirror failure after a commit still returns an ack and preserves later shorthand edits", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new SqliteStore(db);
    let fail = false;
    const mirror = {
      changed() {
        if (fail) throw new Error("export disk full");
      },
    };
    const logs: string[] = [];
    const boards = new Registry(prepareElements, (m) => logs.push(m), { store, mirror });
    const board = "after";
    await boards.lifecycle(board, "create");
    await edit(boards, board, (b) => b.create({ id: "x", ...rect }));

    fail = true;
    expect(await edit(boards, board, (b) => b.update("x", { x: 5 }))).toMatchObject({ type: "ack", rev: 2 });
    expect(logs.some((l) => l.includes("warning") && l.includes("export disk full"))).toBe(true);
    expect(boards.read(board).shorthandElement("x")).toMatchObject({ x: 5 });

    fail = false;
    expect(await edit(boards, board, (b) => b.update("x", { y: 7 }))).toMatchObject({ type: "ack", rev: 3 });
    expect(store.element(board, "x")?.element).toMatchObject({ x: 5, y: 7 });
    const reloaded = new Registry(prepareElements, () => {}, { store });
    expect(reloaded.read(board).shorthandElement("x")).toMatchObject({ x: 5, y: 7 });
  } finally {
    db.close();
  }
});

test("shorthand cannot commit a draft derived before the board's epoch changes", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new SqliteStore(db);
    let rotate = false;
    const boards = new Registry(
      (raw) => {
        if (rotate) store.rotateEpoch("rotate");
        return prepareElements(raw);
      },
      () => {},
      { store },
    );
    await boards.lifecycle("rotate", "create");
    expect(await edit(boards, "rotate", (b) => b.create({ id: "x", ...rect }))).toMatchObject({ rev: 1 });
    rotate = true;
    const tx = "old-epoch";
    expect(await edit(boards, "rotate", (b) => b.update("x", { x: 99 }), tx)).toMatchObject({
      type: "nack",
      code: "precondition_failed",
      rev: 1,
    });
    expect(store.element("rotate", "x")?.element.x).toBe(0);
    expect(store.findTx("rotate", me.client, tx)).toBeNull();
  } finally {
    db.close();
  }
});

test("a throwing V2 subscriber cannot suppress other deliveries or export", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new SqliteStore(db);
    const mirrored: (number | undefined)[] = [];
    const boards = new Registry(prepareElements, () => {}, {
      store,
      mirror: { changed: (id) => mirrored.push(store.board(id)?.rev) },
    });
    const board = "delivery";
    await boards.lifecycle(board, "create");
    await edit(boards, board, (b) => b.create({ id: "box", ...rect }));
    let fail = false;
    let disconnected = 0;
    await boards.v2Subscribe(
      {
        ...client("bad"),
        close() {
          disconnected++;
        },
        send() {
          if (fail) throw Error("disconnected");
        },
      },
      board,
    );
    const good = client("good");
    await boards.v2Subscribe(good, board);
    fail = true;
    expect(await edit(boards, board, (b) => b.update("box", { x: 42 }))).toMatchObject({ type: "ack", rev: 2 });
    expect(good.received.at(-1)).toMatchObject({ type: "delta", rev: 2, elements: [{ id: "box", x: 42 }] });
    expect(mirrored).toEqual([1, 2]);
    expect(disconnected).toBe(1);
  } finally {
    db.close();
  }
});
