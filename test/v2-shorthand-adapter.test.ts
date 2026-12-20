import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import type { Op, ServerMessage } from "../src/protocol/index.ts";
import { agentApi } from "../src/sidecar/agent-api.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";
import { withSeeds } from "../src/sidecar/seeds.ts";

const dirs: string[] = [];
const opened: { close(): void }[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A Registry over the store in `dir`, as the engine builds it (SDK conversion included). */
function engine(dir: string): Registry {
  const db = openDatabase(join(dir, "boards.db"));
  opened.push(db);
  return new Registry(
    (raw) => prepareElements(withSeeds(raw)),
    () => {},
    {
      store: new SqliteStore(db),
      blobs: new BlobStore(db, join(dir, "blobs")),
    },
  );
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "v2-scene-"));
  dirs.push(dir);
  return dir;
}

function client(id: string) {
  const frames: ServerMessage[] = [];
  const sub: V2Sub = {
    client: { id, kind: "web" },
    actor: { kind: "human" },
    send: (data) => frames.push(JSON.parse(data)),
  };
  const snapshot = () => frames.find((f) => f.type === "snapshot");
  return { sub, frames, snapshot };
}

const transact = (boards: Registry, sub: V2Sub, board: string, ops: Op[]) =>
  boards.v2Transact(sub, { type: "tx", board, id: crypto.randomUUID(), ops });
const edit = (boards: Registry, board: string, action: string, body: object) =>
  agentApi(
    boards,
    new Request(`http://127.0.0.1/v2/boards/${board}/${action}`, {
      method: "POST",
      body: JSON.stringify({ id: crypto.randomUUID(), ...body }),
    }),
    board,
    action,
  );

const native = {
  angle: 0,
  seed: 123,
  version: 14,
  versionNonce: 42,
  isDeleted: false,
  groupIds: [],
  roundness: null,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeStyle: "solid",
  strokeWidth: 2,
  roughness: 1,
  opacity: 100,
  locked: false,
  link: null,
  frameId: null,
  boundElements: null,
  updated: 1,
};
const back = {
  ...native,
  id: "back",
  type: "rectangle",
  x: 10,
  y: 0,
  width: 100,
  height: 80,
  index: "a0",
};
const front = {
  ...native,
  id: "front",
  type: "rectangle",
  x: 300,
  y: 40,
  width: 100,
  height: 60,
  index: "a2",
};
// An editor-drawn elbow route that no rule would produce: a dogleg with a locked middle segment.
const routePoints = [
  [0, 0],
  [60, 0],
  [60, 74],
  [173, 74],
];
const route = {
  ...native,
  id: "route",
  type: "arrow",
  x: 120,
  y: 53,
  width: 173,
  height: 74,
  index: "a1",
  points: routePoints,
  elbowed: true,
  startBinding: {
    elementId: "back",
    focus: 0.3,
    gap: 10,
    fixedPoint: [1, 0.63],
  },
  endBinding: { elementId: "front", focus: 0.2, gap: 7, fixedPoint: [0, 0.5] },
  fixedSegments: [{ index: 2, start: [60, 0], end: [60, 74] }],
  startArrowhead: null,
  endArrowhead: "arrow",
  lastCommittedPoint: null,
};

test("an editor-routed arrow keeps its route across agent edits and restart", async () => {
  const dir = scratch();
  let boards = engine(dir);
  const editor = client("editor");
  await boards.v2Subscribe(editor.sub, "spike", undefined, true);
  expect(
    await transact(
      boards,
      editor.sub,
      "spike",
      [back, route, front].map((element) => ({ op: "create", element })),
    ),
  ).toMatchObject({ type: "ack" });

  expect(
    (
      await edit(boards, "spike", "add", {
        element: { id: "note", type: "rectangle", x: 600, y: 300 },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await edit(boards, "spike", "update", {
        target: "note",
        fields: { x: 650 },
      })
    ).status,
  ).toBe(200);
  const rev = boards.revision("spike")?.rev;
  const routing = {
    x: 120,
    y: 53,
    points: routePoints,
    fixedSegments: route.fixedSegments,
  };
  expect(boards.get("spike").canon.element("spike", "route")?.element).toMatchObject(routing);

  boards = engine(dir);
  const reader = client("reader");
  await boards.v2Subscribe(reader.sub, "spike");
  expect(reader.snapshot()?.rev).toBe(rev);
  expect(reader.snapshot()?.elements.find((e) => e.id === "route")).toMatchObject(routing);
  expect(
    (
      await edit(boards, "spike", "update", {
        target: "note",
        fields: { y: 360 },
      })
    ).status,
  ).toBe(200);
  expect(boards.get("spike").canon.element("spike", "route")?.element).toMatchObject(routing);
});

test("a fresh snapshot preserves the editor's z-order across restart", async () => {
  const dir = scratch();
  let boards = engine(dir);
  await boards.lifecycle("z", "create");
  expect(
    (
      await edit(boards, "z", "add", {
        elements: ["a", "b", "c"].map((id, i) => ({
          id,
          type: "rectangle",
          x: i * 50,
          y: 0,
          label: { text: id },
        })),
      })
    ).status,
  ).toBe(200);
  const editor = client("editor");
  await boards.v2Subscribe(editor.sub, "z");
  const top = editor.snapshot()?.elements.at(-1)?.index;
  expect(typeof top).toBe("string");
  expect(await transact(boards, editor.sub, "z", [{ op: "set", id: "a", fields: { index: `${top}V` } }])).toMatchObject(
    { type: "ack" },
  );

  const first = client("first");
  await boards.v2Subscribe(first.sub, "z");
  const order = (s: ReturnType<typeof client>) => s.snapshot()?.elements.map((e) => e.id);
  expect(order(first)?.filter((id) => !id.endsWith("-label"))).toEqual(["b", "c", "a"]);
  boards = engine(dir);
  const restarted = client("restarted");
  await boards.v2Subscribe(restarted.sub, "z");
  expect(order(restarted)).toEqual(order(first));
});

test("status and board listings count live labels separately before and after restart", async () => {
  const dir = scratch();
  let boards = engine(dir);
  const id = "counts";
  await boards.lifecycle(id, "create");
  expect(
    (
      await edit(boards, id, "add", {
        elements: [
          {
            id: "kept",
            type: "rectangle",
            x: 0,
            y: 0,
            label: { text: "Kept" },
          },
          { id: "removed", type: "rectangle", x: 100, y: 0 },
        ],
      })
    ).status,
  ).toBe(200);
  expect((await edit(boards, id, "delete", { target: "removed" })).status).toBe(200);
  const get = async (action: string) =>
    (await agentApi(boards, new Request(`http://localhost/v2/boards/${id}/${action}`), id, action)).json();
  const listing = [{ id, elements: 2, viewers: 0 }];
  expect(boards.list()).toEqual(listing);
  expect(await get("status")).toMatchObject({ elements: 2 });
  expect(await get("describe")).toMatchObject({
    elements: [{ id: "kept", label: { text: "Kept" } }],
  });

  boards = engine(dir);
  expect(boards.list()).toEqual(listing);
  expect(await get("status")).toMatchObject({ elements: 2 });
});

test("a metadata-only snapshot advances the delta stream before the next edit", async () => {
  const boards = engine(scratch());
  const board = "sequence";
  const editor = client("editor");
  const watcher = client("watcher");
  await boards.v2Subscribe(editor.sub, board, undefined, true);
  await boards.v2Subscribe(watcher.sub, board);
  expect(await transact(boards, editor.sub, board, [{ op: "snapshot.save", name: "first" }])).toMatchObject({
    type: "ack",
    rev: 1,
  });
  expect(
    (
      await edit(boards, board, "add", {
        element: {
          id: "next",
          type: "rectangle",
          x: 0,
          y: 0,
          width: 40,
          height: 20,
        },
      })
    ).status,
  ).toBe(200);
  expect(watcher.frames).toMatchObject([
    { type: "snapshot", rev: 0 },
    { type: "delta", from: 0, rev: 1, elements: [] },
    { type: "delta", from: 1, rev: 2, elements: [{ id: "next" }] },
  ]);
});

test("file replacement updates the v2 delta and shorthand reads without editing canonical geometry", async () => {
  const dir = scratch();
  let boards = engine(dir);
  const id = "images";
  await boards.lifecycle(id, "create");
  const watcher = client("watcher");
  await boards.v2Subscribe(watcher.sub, id);
  const live = boards.get(id);
  const who = { client: "cli", actor: { kind: "agent" } };
  const file = "photo";
  await live.publishFile(file, new Uint8Array([1]), "image/png", who);
  expect(
    (
      await edit(boards, id, "add", {
        element: {
          type: "image",
          fileId: file,
          id: "pic",
          x: 0,
          y: 0,
          width: 10,
          height: 10,
        },
      })
    ).status,
  ).toBe(200);
  const before = live.canon.element(id, "pic");
  expect(before?.element.fileId).toBe(file);
  const ref = await live.publishFile(file, new Uint8Array([2]), "image/png", who);
  expect(watcher.frames.at(-1)).toMatchObject({
    type: "delta",
    rev: ref.rev,
    elements: [],
    files: { photo: { hash: ref.hash } },
  });
  const attachment = {
    customData: { agentFile: { dataURL: "data:image/png;base64,Ag==" } },
  };
  expect(live.shorthandElement("pic")).toMatchObject(attachment);
  expect(live.canon.element(id, "pic")).toEqual(before);

  boards = engine(dir);
  expect(boards.list()).toEqual([{ id, elements: 1, viewers: 0 }]);
  expect(boards.get(id).shorthandElement("pic")).toMatchObject(attachment);
});

test("a slow agent upload publishes once to the current subscribers after idle eviction", async () => {
  const boards = engine(scratch());
  const id = "slow";
  await boards.lifecycle(id, "create");
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const pending = agentApi(
    boards,
    new Request("http://localhost/v2/boards/slow/add", {
      method: "POST",
      body: stream.readable,
    }),
    id,
    "add",
  );
  const encode = new TextEncoder();
  await writer.write(encode.encode('{"id":"slow-edit",'));
  await boards.settled();
  boards.unloadIdle(Date.now() + 16 * 60_000);
  const { sub, frames } = client("current");
  await boards.v2Subscribe(sub, id);
  expect((await transact(boards, sub, id, [{ op: "create", element: back }])).type).toBe("ack");
  frames.length = 0;
  await writer.write(encode.encode('"element":{"id":"second","type":"rectangle","x":80,"y":0}}'));
  await writer.close();
  expect((await pending).status).toBe(200);
  expect(frames.filter((f) => f.type === "delta")).toMatchObject([{ from: 1, rev: 2, elements: [{ id: "second" }] }]);
});
