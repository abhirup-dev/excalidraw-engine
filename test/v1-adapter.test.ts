// The v1 adapter on a persistent store: the checks the 6 December spike failed (an editor-routed arrow keeps its
// route; a fresh subscriber gets the board's z-order), across unrelated edits and a restart (a new Registry over the
// same database file), plus revision, media and listing behaviour after a restart.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { handle } from "../src/board/http.ts";
import { parseServerFrame, type ServerMessage } from "../src/canvas/protocol.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Core, Registry, type Viewer } from "../src/sidecar/boards.ts";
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
  const store = new SqliteStore(db);
  const core: Core = { store, blobs: new BlobStore(db, join(dir, "blobs")) };
  return new Registry(
    (raw) => prepareElements(withSeeds(raw as never)),
    () => {},
    undefined,
    undefined,
    undefined,
    core,
  );
}

const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "v1-adapter-"));
  dirs.push(d);
  return d;
};

function viewer(paints = true) {
  const frames: ServerMessage[] = [];
  const v: Viewer = {
    paints,
    send: (data) => {
      const f = parseServerFrame(data);
      if (f) frames.push(f.msg);
    },
  };
  const scene = () => frames.find((m) => m.type === "scene") as Extract<ServerMessage, { type: "scene" }> | undefined;
  return { v, frames, scene };
}

const call = (boards: Registry, method: string, path: string, body?: unknown) =>
  handle(
    boards,
    new Request(`http://127.0.0.1${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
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
const back = { ...native, id: "back", type: "rectangle", x: 10, y: 0, width: 100, height: 80, index: "a0" };
const front = { ...native, id: "front", type: "rectangle", x: 300, y: 40, width: 100, height: 60, index: "a2" };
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
  startBinding: { elementId: "back", focus: 0.3, gap: 10, fixedPoint: [1, 0.63] },
  endBinding: { elementId: "front", focus: 0.2, gap: 7, fixedPoint: [0, 0.5] },
  fixedSegments: [{ index: 2, start: [60, 0], end: [60, 74] }],
  startArrowhead: null,
  endArrowhead: "arrow",
  lastCommittedPoint: null,
};

test("an editor-routed arrow keeps its route across unrelated edits, a restart and a fresh subscriber", async () => {
  const dir = scratch();
  let boards = engine(dir);
  const mod = viewer();
  await boards.subscribe(mod.v, "spike");
  await boards.onClient(mod.v, "spike", {
    type: "ops",
    ops: [back, route, front].map((element) => ({ op: "create", element: element as never })),
  });
  await boards.get("spike").settled();
  const routed = () => boards.get("spike").prepared.get("route") as unknown as typeof route;
  expect(routed()).toMatchObject({ x: 120, y: 53, points: routePoints, fixedSegments: route.fixedSegments });

  // Unrelated agent edits (a new shape, then moving it) leave the route alone.
  expect(
    (await call(boards, "POST", "/b/spike/api/elements", { id: "note", type: "rectangle", x: 600, y: 300 })).status,
  ).toBe(200);
  expect((await call(boards, "PUT", "/b/spike/api/elements/note", { x: 650 })).status).toBe(200);
  await boards.get("spike").settled();
  expect(routed()).toMatchObject({ x: 120, y: 53, points: routePoints });
  const rev = boards.get("spike").rev;

  // Restart: a new engine over the same store serves the same route at the same revision, without re-deriving.
  boards = engine(dir);
  expect(boards.get("spike").rev).toBe(rev);
  expect(routed()).toMatchObject({ x: 120, y: 53, points: routePoints, fixedSegments: route.fixedSegments });
  const fresh = viewer();
  await boards.subscribe(fresh.v, "spike");
  expect(fresh.scene()?.rev).toBe(rev);
  expect(fresh.scene()?.elements.find((e) => e.id === "route")).toMatchObject({ points: routePoints });
  expect((await call(boards, "PUT", "/b/spike/api/elements/note", { y: 360 })).status).toBe(200);
  await boards.get("spike").settled();
  expect(routed()).toMatchObject({ x: 120, y: 53, points: routePoints });
  expect(boards.get("spike").rev).toBe(rev + 1);
});

test("a fresh subscriber gets the board's z-order, before and after a restart", async () => {
  const dir = scratch();
  let boards = engine(dir);
  for (const [id, x] of [
    ["a", 0],
    ["b", 50],
    ["c", 100],
  ] as const)
    expect(
      (await call(boards, "POST", "/b/z/api/elements", { id, type: "rectangle", x, y: 0, label: { text: id } })).status,
    ).toBe(200);
  await boards.get("z").settled();
  // The editor brings `a` to the front.
  const mod = viewer();
  await boards.subscribe(mod.v, "z");
  const top = [...boards.get("z").prepared.values()]
    .map((e) => e.index as string)
    .sort()
    .at(-1) as string;
  await boards.onClient(mod.v, "z", { type: "ops", ops: [{ op: "update", id: "a", fields: { index: `${top}V` } }] });
  await boards.get("z").settled();

  const order = (s: ReturnType<typeof viewer>) => s.scene()?.elements.map((e) => e.id);
  const want = ["b", "b-label", "c", "c-label", "a"];
  const first = viewer(false);
  await boards.subscribe(first.v, "z");
  expect(order(first)?.filter((id) => id !== "a-label")).toEqual(want);
  // a's label is drawn above its container.
  expect(order(first)?.indexOf("a-label")).toBeGreaterThan(order(first)?.indexOf("a") ?? Infinity);

  boards = engine(dir);
  const restarted = viewer(false);
  await boards.subscribe(restarted.v, "z");
  expect(order(restarted)).toEqual(order(first));
});

test("after a restart images come back inline, the listing comes from the store, and agent edits keep working", async () => {
  const dir = scratch();
  let boards = engine(dir);
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const image = {
    id: "pic",
    type: "image",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    fileId: "file-1",
    status: "saved",
    customData: { agentFile: { id: "file-1", dataURL: png, mimeType: "image/png", created: 5 } },
  };
  expect((await call(boards, "POST", "/b/m/api/elements", image)).status).toBe(200);
  expect(
    (
      await call(boards, "POST", "/b/m/api/elements", {
        id: "box",
        type: "rectangle",
        x: 50,
        y: 0,
        label: { text: "Hi" },
      })
    ).status,
  ).toBe(200);
  await boards.get("m").settled();
  // The store holds the reference only; the bytes are a blob.
  const stored = boards.get("m").canon.element("m", "pic")?.element as Record<string, unknown>;
  expect(stored.fileId).toBe("file-1");
  expect(stored.customData).toBeUndefined();

  boards = engine(dir);
  const listing = (await (await call(boards, "GET", "/boards")).json()) as { boards: unknown };
  expect(listing.boards).toEqual([{ id: "m", elements: 3, viewers: 0 }]);
  const v = viewer(false);
  await boards.subscribe(v.v, "m");
  expect(v.scene()?.elements.find((e) => e.id === "pic")).toMatchObject({
    customData: { agentFile: { id: "file-1", dataURL: png, mimeType: "image/png", created: 5 } },
  });
  // The raw model is a projection of the store (eng-2xt.3.30): the generated label is the container's `label`
  // shorthand again, as before the restart, and relabelling derives.
  const box = (await (await call(boards, "GET", "/b/m/api/elements/box")).json()) as { element: { label: unknown } };
  expect(box.element.label).toMatchObject({ text: "Hi" });
  expect((await call(boards, "GET", "/b/m/api/elements/box-label")).status).toBe(404);
  expect((await call(boards, "PUT", "/b/m/api/elements/box", { label: { text: "Hello" } })).status).toBe(200);
  await boards.get("m").settled();
  // The box keeps its stored size (it is complete now), so the longer label wraps inside it.
  expect(boards.get("m").prepared.get("box-label")).toMatchObject({ originalText: "Hello", containerId: "box" });
});

test("a v1 subscriber receives consecutive patches through a v2 snapshot and subsequent edit", async () => {
  const boards = engine(scratch());
  const mod = viewer(false);
  await boards.subscribe(mod.v, "seq");
  const sub = { client: { id: "web", kind: "web" as const }, actor: { kind: "human" as const }, send: () => {} };
  await boards.v2Subscribe(sub, "seq", undefined, true);
  const before = mod.scene()?.rev ?? -1;
  expect(
    await boards.v2Transact(sub, {
      type: "tx",
      board: "seq",
      id: "snapshot",
      ops: [{ op: "snapshot.save", name: "first" }],
    }),
  ).toMatchObject({ type: "ack" });
  const result = await call(boards, "POST", "/b/seq/api/elements/batch", {
    elements: [{ id: "next", type: "rectangle", x: 0, y: 0, width: 40, height: 20 }],
  });
  expect(result.ok).toBe(true);
  const patches = mod.frames.filter((m) => m.type === "patch");
  expect(patches.map((m) => m.rev)).toEqual([before + 1, before + 2]);
  expect(patches[0]).toMatchObject({ upsert: [], remove: [] });
  expect(patches[1]?.upsert[0]?.id).toBe("next");
  expect(mod.frames.filter((m) => m.type === "scene")).toHaveLength(1);
});

test("file replacement refreshes connected v1 and v2 subscribers without editing canonical geometry", async () => {
  const boards = engine(scratch()),
    id = "images";
  await boards.lifecycle(id, "create");
  const v = viewer(false);
  await boards.subscribe(v.v, id);
  const received: unknown[] = [];
  await boards.v2Subscribe(
    { client: { kind: "web", id: "watch" }, actor: { kind: "human" }, send: (data) => received.push(JSON.parse(data)) },
    id,
  );
  const live = boards.get(id);
  const who = { client: "cli", actor: { kind: "agent" } };
  await live.publishFile("photo", new Uint8Array([1]), "image/png", who);
  await boards.write(
    id,
    (b) => b.create({ type: "image", fileId: "photo", id: "pic", x: 0, y: 0, width: 10, height: 10 }),
    who,
  );
  const before = live.canon.element(id, "pic");
  const ref = await live.publishFile("photo", new Uint8Array([2]), "image/png", who);
  expect(v.frames.at(-1)).toMatchObject({
    type: "patch",
    rev: ref.rev,
    upsert: [{ id: "pic", customData: { agentFile: { dataURL: "data:image/png;base64,Ag==" } } }],
  });
  expect(received.at(-1)).toMatchObject({
    type: "delta",
    rev: ref.rev,
    elements: [],
    files: { photo: { hash: ref.hash } },
  });
  expect(live.canon.element(id, "pic")).toEqual(before);
});
