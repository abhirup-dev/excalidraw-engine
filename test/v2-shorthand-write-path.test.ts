import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Board } from "../src/board/store.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";

const client = (id: string): V2Sub & { received: unknown[] } => {
  const received: unknown[] = [];
  return { client: { id, kind: "web" }, actor: { kind: "human" }, send: (d) => received.push(JSON.parse(d)), received };
};
const rect = { type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
const me = { client: "test-agent", actor: { kind: "agent", name: "tester" } };

const edit = (boards: Registry, board: string, job: (draft: Board) => void, id = crypto.randomUUID()) =>
  boards.get(board).agentTx(me, { type: "tx", board, id, ops: [] }, false, async (draft) => {
    job(draft);
  });

test("a socket transaction queues behind agent shorthand conversion", async () => {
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
  const socket = boards.v2Transact(editor, {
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
  expect(boards.get(board).canon.element(board, "x")?.element).toMatchObject({ x: 99, y: 50 });
  expect(boards.board(board).get("x")).toMatchObject({ x: 99, y: 50 });
});

test("a failed shorthand conversion leaves the canonical store and agent projection intact", async () => {
  let fail = false;
  const boards = new Registry((raw) => {
    if (fail) throw new Error("converter broke");
    return prepareElements(raw);
  });
  const board = "bad";
  await boards.lifecycle(board, "create");
  expect(await edit(boards, board, (b) => b.create({ id: "keep", ...rect }))).toMatchObject({ type: "ack", rev: 1 });
  fail = true;
  await expect(edit(boards, board, (b) => b.create({ id: "new", ...rect }))).rejects.toThrow("converter broke");
  expect(boards.revision(board)?.rev).toBe(1);
  expect(
    boards
      .board(board)
      .list()
      .map((e) => e.id),
  ).toEqual(["keep"]);
  expect(boards.get(board).canon.element(board, "new")).toBeNull();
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
  expect(boards.board(board).list()).toEqual([]);
});

test("the live agent projection refuses direct edits", () => {
  const boards = new Registry(prepareElements);
  expect(() => boards.board("ro").create({ id: "z", ...rect })).toThrow(/outside a write/);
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
    expect(boards.board(board).get("x")).toMatchObject({ x: 5 });

    fail = false;
    expect(await edit(boards, board, (b) => b.update("x", { y: 7 }))).toMatchObject({ type: "ack", rev: 3 });
    expect(store.element(board, "x")?.element).toMatchObject({ x: 5, y: 7 });
    const reloaded = new Registry(prepareElements, () => {}, { store });
    expect(reloaded.board(board).get("x")).toMatchObject({ x: 5, y: 7 });
  } finally {
    db.close();
  }
});

test("a failure adopting a socket commit still acks it and rebuilds the agent projection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "after-commit-"));
  const db = openDatabase(":memory:");
  try {
    let fail = false;
    const blobs = new (class extends BlobStore {
      override file(board: string, fileId: string) {
        if (fail) throw new Error("blob index unreadable");
        return super.file(board, fileId);
      }
    })(db, dir);
    const store = new SqliteStore(db);
    const logs: string[] = [];
    const boards = new Registry(prepareElements, (m) => logs.push(m), {
      store,
      blobs,
      event: ({ tx }) => {
        if (tx === "t-pic") fail = true;
      },
    });
    const board = "img";
    await boards.lifecycle(board, "create");
    await boards.get(board).publishFile("f1", new Uint8Array([1]), "image/png", me);
    expect(
      await edit(boards, board, (b) =>
        b.batch([
          { ...rect, id: "pic", type: "image", fileId: "f1" },
          { id: "box", ...rect },
        ]),
      ),
    ).toMatchObject({ type: "ack" });

    const editor = client("editor");
    await boards.v2Subscribe(editor, board);
    const ack = await boards.v2Transact(editor, {
      type: "tx",
      board,
      id: "t-pic",
      ops: [{ op: "set", id: "pic", fields: { x: 40 } }],
    });
    fail = false;
    expect(ack).toMatchObject({ type: "ack" });
    expect(logs.some((l) => l.includes("warning") && l.includes("blob index unreadable"))).toBe(true);
    expect(boards.board(board).get("pic")).toMatchObject({ x: 40 });

    await edit(boards, board, (b) => b.update("box", { x: 3 }));
    expect(store.element(board, "pic")?.element).toMatchObject({ x: 40 });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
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
