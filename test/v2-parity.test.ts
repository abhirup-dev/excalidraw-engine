import { agentApi } from "../src/sidecar/agent-api.ts";
import { startEngine } from "./support/v2-engine.ts";
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import type { BoardElement, Snapshot } from "../src/board/store.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Convert, Registry } from "../src/sidecar/boards.ts";
const convert: Convert = (raw) => prepareElements(raw);
const engine = startEngine(new Registry(convert));
const dir = mkdtempSync(join(tmpdir(), "v2-parity-"));
const db = openDatabase(join(dir, "boards.db"));
const blobs = new BlobStore(db, join(dir, "blobs"));
const files = startEngine(new Registry(convert, () => {}, { store: new SqliteStore(db), blobs }));
afterAll(() => {
  engine.stop();
  files.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** An answer: `http` is the status code; a block put also carries the block's own `status`. */
type Answer = Record<string, unknown> & { http: number };
async function ask(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  origin = engine.origin,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await fetch(origin + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { http: res.status, ...((await res.json()) as Record<string, unknown>) };
}
let seq = 0;
async function create(name = `parity-${++seq}`): Promise<string> {
  expect((await ask("POST", `/v2/boards/${name}`, {})).http).toBe(201);
  return name;
}
const base = (board: string) => `/v2/boards/${board}`;
const post = (board: string, action: string, body: object) =>
  ask("POST", `${base(board)}/${action}`, { id: `tx-${++seq}`, ...body });
const get = (board: string, action: string, query = "", origin = engine.origin) =>
  ask("GET", `${base(board)}/${action}${query}`, undefined, origin);
const rev = async (board: string) => Number((await get(board, "status")).rev);
async function guards(board: string): Promise<{ ifEpoch: string; ifRev: number }> {
  const { epoch } = await get(board, "status");
  return { ifEpoch: epoch as string, ifRev: await rev(board) };
}
const rect = (id: string, x = 0, extra: Record<string, unknown> = {}) => ({
  id,
  type: "rectangle",
  x,
  y: 0,
  width: 40,
  height: 20,
  ...extra,
});
const SOURCE = "flowchart LR\nA[Start] --> B[End]";
const ids = (elements: unknown) => (elements as { id: string }[]).map((e) => e.id);
/** Ids the converter invents differ per run; everything else must not. */
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const plain = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v).replace(uuid, "uuid")));

test("missing and archived boards stay refused: a v2 board request creates nothing", async () => {
  expect(await get("never-created", "blocks")).toMatchObject({
    http: 404,
    code: "not_found",
    message: "Board not found",
  });
  expect((await post("never-created", "patch", { create: [rect("a")] })).http).toBe(404);
  expect((await post("never-created", "append", { elements: [] })).http).toBe(404);
  expect((await post("never-created", "camera", { action: "fit" })).http).toBe(404);
  expect(engine.boards.exists("never-created")).toBe(false);
  const board = await create();
  await post(board, "patch", { create: [rect("a")] });
  await engine.boards.lifecycle(board, "archive");
  expect(await get(board, "blocks")).toMatchObject({ http: 404, message: "Board not found" });
  expect((await post(board, "patch", { create: [rect("b")] })).http).toBe(404);
  await engine.boards.lifecycle(board, "restore");
  expect((await get(board, "status")).http).toBe(200);
});

test("a mixed patch is one atomic transaction; stale guards and replays change nothing", async () => {
  const board = await create();
  const seed = await post(board, "patch", { create: [rect("a"), rect("b", 50), rect("c", 100)] });
  expect(seed).toMatchObject({ http: 200, rev: 1 });
  expect(seed.created).toBeUndefined(); // Shorthand results are opt-in.
  const mixed = {
    id: "mixed",
    shorthand: true,
    create: [rect("d", 150)],
    update: [{ id: "a", set: { x: 30 } }],
    delete: ["b"],
  };
  const done = await ask("POST", `${base(board)}/patch`, mixed);
  expect(done).toMatchObject({ http: 200, rev: 2, touched: expect.arrayContaining(["a", "d"]) });
  expect(done.created).toMatchObject([{ id: "d", type: "rectangle", x: 150, version: 1 }]);
  expect(done.updated).toMatchObject([{ id: "a", x: 30 }]);
  const scene = async () => (await get(board, "describe")).elements;
  expect(await scene()).toMatchObject([{ id: "a", x: 30 }, { id: "c" }, { id: "d" }]);

  // One failing part refuses the whole patch, with an actionable error.
  const before = await rev(board);
  expect(
    await post(board, "patch", {
      create: [rect("e", 200)],
      update: [{ id: "missing", set: { x: 1 } }],
    }),
  ).toMatchObject({ http: 404, code: "not_found", message: "Element with ID missing not found" });
  expect(await post(board, "patch", { create: "nope" })).toMatchObject({
    http: 400,
    message: "Expected an array of operations",
  });
  expect(await post(board, "patch", { shorthand: "yes", delete: [] })).toMatchObject({
    http: 400,
    message: "shorthand must be boolean",
  });
  expect(await rev(board)).toBe(before);
  expect((await get(board, "get?id=e")).http).toBe(404);

  // A stale revision is refused before the edit runs.
  expect(
    await ask("POST", `${base(board)}/patch`, { ...mixed, id: "stale", ifEpoch: seed.epoch, ifRev: 1 }),
  ).toMatchObject({ http: 409, code: "precondition_failed", rev: before });
  // The same request again is its receipt, not a second edit: nothing is applied and nothing is reported again.
  const replay = await ask("POST", `${base(board)}/patch`, mixed);
  expect(replay).toMatchObject({ http: 200, rev: 2, duplicate: true });
  expect("created" in replay).toBe(false);
  expect("updated" in replay).toBe(false);
  await post(board, "patch", { update: [{ id: "a", set: { x: 77 } }] });
  const later = await ask("POST", `${base(board)}/patch`, mixed);
  expect(later).toMatchObject({ http: 200, duplicate: true });
  expect("created" in later).toBe(false);
  expect("updated" in later).toBe(false);

  // A revision from before the board's history changed is refused the same way: a new history keeps no receipts.
  const { ifEpoch } = await guards(board);
  await engine.boards.lifecycle(board, "archive");
  await engine.boards.lifecycle(board, "restore");
  expect(await ask("POST", `${base(board)}/patch`, { ...mixed, id: "old-epoch", ifEpoch })).toMatchObject({
    http: 409,
    code: "precondition_failed",
    message: "Board history changed. Read a fresh export.",
  });
  expect(await scene()).toMatchObject([{ id: "a", x: 77 }, { id: "c" }, { id: "d" }]);
});

test("an appended batch merges elements and blocks atomically and returns requested shorthand", async () => {
  const board = await create();
  const first = await post(board, "append", { elements: [rect("a"), rect("b", 50)] });
  expect(first).toMatchObject({ http: 200, rev: 1 });
  expect(first.created).toBeUndefined();
  const batch = {
    id: "with-block",
    shorthand: true,
    elements: [rect("grp:a"), rect("grp:b", 50), rect("c", 100)],
    blocks: [{ id: "grp", source: SOURCE, x: 0, y: 0, members: ["grp:a", "grp:b"] }],
  };
  const shown = await ask("POST", `${base(board)}/append`, batch);
  expect(shown.created).toMatchObject([{ id: "grp:a", type: "rectangle", version: 1 }, { id: "grp:b" }, { id: "c" }]);
  expect((await get(board, "blocks")).blocks).toMatchObject([{ id: "grp", members: ["grp:a", "grp:b"] }]);
  expect(ids((await get(board, "describe")).elements)).toEqual(["a", "b", "grp:a", "grp:b", "c"]);

  // A repeated id, an invalid block or a block over existing elements refuses the whole batch.
  const at = await rev(board);
  const block = { id: "bad", source: SOURCE, x: 0, y: 0, members: ["bad:a"] };
  const refused = [
    [{ elements: [rect("d"), rect("a")] }, "id a exists; use update"],
    [
      { elements: [rect("bad:a")], blocks: [{ ...block, members: ["a"] }] },
      'Invalid or duplicate member of diagram block "bad"',
    ],
    [{ elements: "nope" }, "Expected elements"],
  ] as const;
  for (const [body, message] of refused)
    expect(await post(board, "append", body as object)).toMatchObject({ http: 400, message });
  expect(await rev(board)).toBe(at);
  await post(board, "append", { elements: [rect("solo:one", 300)] });
  expect(
    await post(board, "append", {
      elements: [rect("solo:two", 350)],
      blocks: [{ id: "solo", source: SOURCE, x: 0, y: 0, members: ["solo:one"] }],
    }),
  ).toMatchObject({ http: 400, message: 'Diagram block "solo" would claim an existing element' });
  expect((await get(board, "blocks")).blocks).toMatchObject([{ id: "grp" }]);
  const replay = await ask("POST", `${base(board)}/append`, batch);
  expect(replay).toMatchObject({ http: 200, duplicate: true });
  expect(replay.rev).toBeLessThan(await rev(board));
  expect("created" in replay).toBe(false);
  expect(ids((await get(board, "describe")).elements)).toEqual(["a", "b", "grp:a", "grp:b", "c", "solo:one"]);
});

test("an appended batch stages inline image bytes within the import limit", async () => {
  const board = "pics";
  await files.boards.lifecycle(board, "create");
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const agentFile = {
    id: "f",
    mimeType: "image/png",
    created: 1,
    dataURL: "data:image/png;base64," + Buffer.from(png).toString("base64"),
  };
  const image = { id: "pic", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f" };
  const append = (id: string, element: object) =>
    ask("POST", `/v2/boards/${board}/append`, { id, elements: [element] }, files.origin);
  expect(await append("pic", { ...image, customData: { agentFile } })).toMatchObject({
    http: 200,
    rev: 1,
    touched: ["pic"],
  });
  const stored = files.boards.read(board).canon.element(board, "pic")?.element;
  expect(stored).toMatchObject({ id: "pic", fileId: "f" });
  expect(JSON.stringify(stored)).not.toContain("agentFile");
  expect(blobs.file(board, "f")).toMatchObject({ mime: "image/png", size: 9 });
  // Bytes that are not what they claim, or a file nobody uploaded, are refused before anything is staged.
  const wrong = {
    ...image,
    id: "wrong",
    fileId: "g",
    customData: {
      agentFile: {
        ...agentFile,
        id: "g",
        mimeType: "image/jpeg",
        dataURL: "data:image/jpeg;base64," + Buffer.from(png).toString("base64"),
      },
    },
  };
  expect(await append("wrong", wrong)).toMatchObject({ http: 400, message: "Invalid raster image: g" });
  expect(await append("absent", { ...image, id: "absent", fileId: "h" })).toMatchObject({
    http: 400,
    message: "Missing or unsupported raster attachment: h",
  });
  expect([blobs.file(board, "g"), blobs.file(board, "h")]).toEqual([null, null]);
  expect((await get(board, "status", "", files.origin)).rev).toBe(1);
  // Portable image writes accept larger bodies. Raw transactions retain the protocol limit.
  const padding = " ".repeat(5 * 1024 * 1024);
  const send = (action: string, body: object, extra = padding) =>
    fetch(`${files.origin}/v2/boards/${board}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: `large-${action}`, ...body }) + extra,
    });
  expect((await send("append", { elements: [rect("big")] })).status).toBe(200);
  expect((await send("patch", { create: [rect("big-patch")] })).status).toBe(200);
  expect((await send("tx", { ops: [] })).status).toBe(413);
  expect((await send("add", { element: rect("big") })).status).toBe(413);
  const oversized = await send("patch", { create: [rect("too-big")] }, " ".repeat(32 * 1024 * 1024));
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ message: "Request exceeds 33554432 bytes" });
});

test("a patch stages image attachments without leaking bytes into receipts or v2 deltas", async () => {
  const board = "patch-pics";
  await files.boards.lifecycle(board, "create");
  const view = files.boards.read(board);
  const wire: string[] = [];
  await files.boards.v2Subscribe(
    { client: { id: "observer", kind: "agent" }, actor: { kind: "agent" }, send: (s) => wire.push(s) },
    board,
  );

  const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const file = (id: string, byte: number) => ({
    id,
    mimeType: "image/png",
    created: 1,
    dataURL: `data:image/png;base64,${Buffer.from([...pngHeader, byte]).toString("base64")}`,
  });
  const image = (id: string, agentFile: ReturnType<typeof file>) =>
    rect(id, 0, { type: "image", fileId: agentFile.id, customData: { agentFile, source: "scan" } });
  const patch = (id: string, body: object) => ask("POST", `${base(board)}/patch`, { id, ...body }, files.origin);
  const clean = (value: unknown) => {
    expect(JSON.stringify(value)).not.toMatch(/agentFile|data:image/);
  };

  const original = file("f", 1);
  const create = { create: [image("pic", original)], update: [{ id: "pic", x: 10 }], shorthand: true };
  const created = await patch("create", create);
  expect(created).toMatchObject({
    http: 200,
    rev: 1,
    created: [{ id: "pic", fileId: "f", customData: { agentFile: original, source: "scan" } }],
  });
  clean(created.elements);
  const originalRef = blobs.file(board, "f");
  expect(originalRef).toMatchObject({ size: 9 });
  const moved = await patch("move", { update: [{ id: "pic", x: 15 }] });
  expect(moved).toMatchObject({ http: 200, rev: 2, elements: [{ id: "pic", x: 15, fileId: "f" }] });
  clean(moved);
  expect(blobs.file(board, "f")).toEqual(originalRef);

  const replacement = file("g", 2);
  const update = { update: [{ id: "pic", set: { fileId: "g", customData: { agentFile: replacement, note: "new" } } }] };
  const preview = await patch("replace", { ...update, dryRun: true });
  expect(preview).toMatchObject({ http: 200, dryRun: true, rev: 2 });
  clean(preview);
  expect(blobs.file(board, "g")).toBeNull();
  expect(view.canon.element(board, "pic")?.element.fileId).toBe("f");
  expect(wire).toHaveLength(3); // Snapshot and the two committed patches.

  expect(await patch("bad-delete", { ...update, delete: ["missing"] })).toMatchObject({
    http: 404,
    message: "Element with ID missing not found",
  });
  expect(
    await patch("bad-file", {
      ...update,
      create: [rect("bad", 0, { type: "image", fileId: "missing" })],
    }),
  ).toMatchObject({ http: 400, message: "Missing image file missing. Upload the image again before retrying." });
  expect(blobs.file(board, "g")).toBeNull();
  expect(view.canon.element(board, "pic")?.element.fileId).toBe("f");

  const discarded = await patch("discard", {
    create: [image("temporary", file("discarded", 3))],
    delete: ["temporary"],
  });
  expect(discarded).toMatchObject({ http: 200, rev: 2, touched: [] });
  expect(blobs.file(board, "discarded")).toBeNull();

  const replaced = await patch("replace", { ...update, shorthand: true });
  expect(replaced).toMatchObject({
    http: 200,
    rev: 3,
    updated: [{ id: "pic", fileId: "g", customData: { agentFile: replacement, source: "scan", note: "new" } }],
  });
  clean(replaced.elements);
  const replacementRef = blobs.file(board, "g");
  expect(replacementRef).toMatchObject({ size: 9 });
  expect(blobs.file(board, "f")).toEqual(originalRef);
  const replay = await patch("replace", { ...update, shorthand: true });
  expect(replay).toMatchObject({ http: 200, duplicate: true, rev: 3 });
  expect(replay.updated).toBeUndefined();
  clean(replay);
  expect(blobs.file(board, "g")).toEqual(replacementRef);

  const snapshot = await get(board, "snapshot", "", files.origin);
  expect(snapshot.elements).toMatchObject([{ id: "pic", fileId: "g", customData: { source: "scan", note: "new" } }]);
  clean(snapshot);
  expect(JSON.parse(wire.at(-1) ?? "{}")).toMatchObject({ type: "delta", rev: 3, files: { g: { size: 9 } } });

  const sameId = file("g", 3);
  expect(await patch("same-file", { update: [{ id: "pic", customData: { agentFile: sameId } }] })).toMatchObject({
    http: 200,
    rev: 4,
  });
  const sameIdRef = blobs.file(board, "g");
  expect(sameIdRef?.hash).not.toBe(replacementRef?.hash);
  expect(view.shorthandElement("pic")).toMatchObject({ customData: { agentFile: { dataURL: sameId.dataURL } } });
  expect(JSON.parse(wire.at(-1) ?? "{}")).toMatchObject({ type: "delta", rev: 4, files: { g: { size: 9 } } });
  expect(await patch("move-again", { update: [{ id: "pic", x: 20 }] })).toMatchObject({ http: 200, rev: 5 });
  expect(blobs.file(board, "g")).toEqual(sameIdRef);
  clean(wire);
});

test("shorthand only loads image bytes needed by its response", async () => {
  const board = "cold-images";
  await files.boards.lifecycle(board, "create");
  const patch = (body: object) =>
    ask("POST", `${base(board)}/patch`, { id: crypto.randomUUID(), ...body }, files.origin);
  const picture = (id: string, byte: number) => {
    const dataURL = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, byte]).toString("base64")}`;
    return {
      ...rect(id, 0),
      type: "image",
      fileId: id,
      customData: { agentFile: { id, created: 1, mimeType: "image/png", dataURL } },
    };
  };
  const a = picture("a", 81);
  const b = picture("b", 82);
  const load = spyOn(blobs, "get");
  try {
    expect(await patch({ create: [a, b] })).toMatchObject({ http: 200, rev: 1 });
    expect(await patch({ update: [{ id: "a", x: 30 }] })).toMatchObject({ http: 200, rev: 2 });
    expect(load).not.toHaveBeenCalled();

    expect(await patch({ update: [{ id: "a", x: 60 }], shorthand: true })).toMatchObject({
      http: 200,
      rev: 3,
      updated: [{ id: "a", x: 60, customData: a.customData }],
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(blobs.file(board, "a")?.hash);
  } finally {
    load.mockRestore();
  }
});

test("snapshot save reports the shorthand count; list, get and restore report the persisted one", async () => {
  const board = await create();
  await post(board, "block", { target: "flow", source: SOURCE });
  const live = engine.boards.read(board);
  const taken = await post(board, "snapshot", { name: "before" });
  expect(taken.snapshot).toEqual({ name: "before", elementCount: 3, createdAt: expect.any(String) });
  expect((taken.snapshot as { elementCount: number }).elementCount).toBe(live.shorthandElements().length);
  const list = await get(board, "snapshots");
  expect(list).toMatchObject({ http: 200, count: 1, snapshots: [{ name: "before", elementCount: 5 }] });
  expect((list.snapshots as { elementCount: number }[])[0]?.elementCount).toBe(
    live.canon.snapshot(board, "before")?.elements.length,
  );
  expect((await get(board, "snapshots?name=before")).snapshot).toMatchObject({ name: "before" });
  expect(((await get(board, "snapshots?name=before")).snapshot as Snapshot).elements).toHaveLength(5);
  expect(await get(board, "snapshots?name=absent")).toMatchObject({
    http: 404,
    code: "not_found",
    message: 'Snapshot "absent" not found',
  });

  const cleared = await post(board, "clear", await guards(board));
  expect(cleared).toMatchObject({ http: 200, cleared: 3 });
  expect((await get(board, "describe")).elements).toEqual([]);
  const restored = await post(board, "restore-snapshot", { name: "before", ...(await guards(board)) });
  expect(restored).toMatchObject({ http: 200, snapshot: { name: "before", elementCount: 5 } });
  expect((await get(board, "blocks")).blocks).toMatchObject([{ id: "flow", source: SOURCE }]);
  expect(live.shorthandElements()).toHaveLength(3);

  // Replays answer with the receipt alone: no count is read again, and the clear is not applied a second time.
  const again = await ask("POST", `${base(board)}/snapshot`, { id: taken.id, name: "before" });
  expect(again).toMatchObject({ http: 200, duplicate: true });
  expect("snapshot" in again).toBe(false);
  const oldClear = await ask("POST", `${base(board)}/clear`, {
    id: cleared.id,
    ifEpoch: cleared.epoch,
    ifRev: 1,
  });
  expect(oldClear).toMatchObject({ http: 200, duplicate: true });
  expect("cleared" in oldClear).toBe(false);
  expect(live.shorthandElements()).toHaveLength(3);
});

test("block put, move, detach and remove report status and errors", async () => {
  const board = await create();
  const live = engine.boards.read(board);
  const put = await post(board, "block", { target: "flow", source: SOURCE });
  expect(put).toMatchObject({ http: 200, rev: 1, block: { id: "flow", source: SOURCE, x: 0, y: 0 } });
  expect(put.status).toBe("created");
  const members = (r: Answer) => (r.block as { members: string[] }).members;
  expect(members(put)).toHaveLength(3);
  const member = members(put)[1]!;
  const at = (id: string) => (({ x, y }: BoardElement) => ({ x, y }))(live.shorthandElement(id));
  expect((await get(board, "blocks")).blocks).toMatchObject([{ id: "flow", source: SOURCE }]);
  expect((await get(board, "blocks?target=flow")).block).toEqual(put.block);
  expect(await get(board, "blocks?target=absent")).toMatchObject({
    http: 404,
    code: "not_found",
    message: 'Diagram block "absent" not found',
  });
  expect(await get(board, "blocks?target=bad!id")).toMatchObject({
    http: 400,
    message: "Use a block ID of up to 64 letters, digits, hyphens or underscores",
  });

  const moved = await post(board, "block", { target: "flow", action: "move", x: 300, y: 50 });
  expect(moved).toMatchObject({ http: 200, rev: 2, block: { x: 300, y: 50, source: SOURCE } });
  expect("status" in moved).toBe(false);
  expect(at(member)).toEqual({ x: 300, y: 50 });
  const same = await post(board, "block", { target: "flow", source: SOURCE });
  expect(same).toMatchObject({ http: 200, rev: 2, status: "unchanged" });
  expect(same.block).toEqual(moved.block);
  expect(await post(board, "block", { target: "flow", source: SOURCE, x: 10, y: 20 })).toMatchObject({
    http: 200,
    rev: 3,
    status: "moved",
    block: { x: 10, y: 20 },
  });
  expect(at(member)).toEqual({ x: 10, y: 20 });
  const next = `${SOURCE}\nB --> C[Done]`;
  const updated = await post(board, "block", { target: "flow", source: next });
  expect(updated).toMatchObject({ http: 200, rev: 4, status: "updated", block: { source: next, x: 10, y: 20 } });
  expect(members(updated).length).toBeGreaterThan(3);

  const refused = [
    [
      { source: "unrelated", expectedSource: SOURCE },
      409,
      'Diagram block "flow" source changed. Read it before retrying.',
    ],
    [{ action: "move", x: 1, y: 1, expectedSource: next }, 400, "Expected source text is only supported for block put"],
    [{ action: "move" }, 400, "Move needs a block position"],
    [{ action: "move", x: 1 }, 400, "Block position needs finite x and y coordinates"],
    [{ x: 5, y: 5 }, 400, "Expected Mermaid source text"],
    [{ source: "not Mermaid" }, 400, "Unrecognized Mermaid diagram type"],
    [{ action: "regenerate", source: SOURCE }, 404, "Unknown block operation"],
  ] as const;
  for (const [body, http, message] of refused)
    expect(await post(board, "block", { target: "flow", ...body })).toMatchObject({ http, message });
  expect(await post(board, "block", { target: "absent", action: "move", x: 1, y: 1 })).toMatchObject({
    http: 404,
    message: 'Diagram block "absent" not found',
  });
  expect(await rev(board)).toBe(4);
  expect((await get(board, "blocks")).blocks).toMatchObject([{ id: "flow", source: next }]);

  // A preview reports what the edit would do and commits nothing.
  expect(await post(board, "block", { target: "flow", action: "move", x: 400, y: 400, dryRun: true })).toMatchObject({
    http: 200,
    rev: 4,
    dryRun: true,
    block: { x: 400, y: 400 },
  });
  expect(at(member)).toEqual({ x: 10, y: 20 });

  const detached = await post(board, "block", { target: "flow", action: "detach" });
  expect(detached).toMatchObject({ http: 200, rev: 5, detached: true });
  expect("block" in detached).toBe(false);
  expect((await get(board, "blocks")).blocks).toEqual([]);
  expect(live.shorthandElement(member)).toBeTruthy();
  // The detached elements keep their anchor ids, so the same source needs a new block.
  expect(await post(board, "block", { target: "flow", source: SOURCE })).toMatchObject({
    http: 400,
    message: `Diagram block element "${member}" conflicts with another element`,
  });
  const removed = await post(board, "block", { target: "next", source: SOURCE });
  expect(removed).toMatchObject({ http: 200, rev: 6, status: "created", block: { id: "next" } });
  const fresh = members(removed)[1]!;
  const gone = await post(board, "block", { target: "next", action: "remove" });
  expect(gone).toMatchObject({ http: 200, rev: 7, detached: false });
  expect("block" in gone).toBe(false);
  expect((await get(board, "blocks")).blocks).toEqual([]);
  expect((await get(board, `get?id=${encodeURIComponent(fresh)}`)).http).toBe(404);
  expect((await get(board, `get?id=${encodeURIComponent(member)}`)).http).toBe(200);

  // The receipt of an earlier put never recreates the block and reports nothing it did not do now.
  const replay = await ask("POST", `${base(board)}/block`, { id: removed.id, target: "next", source: SOURCE });
  expect(replay).toMatchObject({ http: 200, duplicate: true });
  expect("block" in replay).toBe(false);
  expect("status" in replay).toBe(false);
  expect((await get(board, "blocks")).blocks).toEqual([]);
  expect((await get(board, `get?id=${encodeURIComponent(fresh)}`)).http).toBe(404);
});

test("search filters by type, bounding box and exact fields", async () => {
  const board = await create();
  await post(board, "patch", {
    create: [
      rect("r1", 0, { strokeColor: "#e03131" }),
      rect("r2", 100, { strokeColor: "#1971c2" }),
      rect("e1", 200, { type: "ellipse", strokeColor: "#e03131" }),
    ],
  });
  for (const [query, expected] of [
    ["", ["r1", "r2", "e1"]],
    ["?type=rectangle", ["r1", "r2"]],
    ["?x_min=50&x_max=250", ["r2", "e1"]],
    ["?y_max=-1", []],
    ["?type=rectangle&strokeColor=%23e03131", ["r1"]],
    ["?strokeColor=%231971c2", ["r2"]],
  ] as const) {
    const found = await get(board, `search${query}`);
    expect(found.http).toBe(200);
    expect(ids(found.elements)).toEqual([...expected]);
    expect(found.count).toBe((found.elements as unknown[]).length);
  }
  expect(ids((await get(board, "search?type=rectangle")).elements)).toEqual(["r1", "r2"]);
  expect(ids((await get(board, "search")).elements)).toEqual(["r1", "r2", "e1"]);
  expect((await get(board, "search?y_max=-1")).elements).toEqual([]);
  expect(await get(board, "no-such-route")).toMatchObject({ http: 404, code: "not_found" });
});

test("camera and screenshot report errors without changing the board", async () => {
  const board = await create();
  await post(board, "patch", { create: [rect("a", 0, { width: 80, height: 40 })] });
  expect(await post(board, "camera", { action: "fit" })).toEqual({
    http: 409,
    success: false,
    error: "Open the board in a viewer first",
  });
  const frames: string[] = [];
  await engine.boards.v2Subscribe(
    { client: { id: "viewer", kind: "web" }, actor: { kind: "human" }, send: (d) => frames.push(d) },
    board,
  );
  const before = await rev(board);
  const shot = await post(board, "camera", { action: "pan", x: 5, y: 10 });
  expect(shot).toMatchObject({ success: true, subscribers: 1, shot: { type: "camera", action: "pan", x: 5, y: 10 } });
  expect(JSON.parse(frames.at(-1)!)).toMatchObject({ type: "camera", action: "pan", board });
  expect(await post(board, "camera", { action: "spin" })).toEqual({
    http: 400,
    success: false,
    error: "Expected focus, fit, pan, zoom or center",
  });
  expect(await rev(board)).toBe(before);
  for (const body of [
    { format: "svg" },
    { format: "png" },
    { format: "gif" },
    { format: "png", renderer: "browser" },
  ]) {
    const result = await post(board, "screenshot", body);
    if (body.renderer || body.format === "gif") expect(result).toMatchObject({ http: 400, success: false });
    else expect(result).toMatchObject({ http: 200, format: body.format, renderer: "node" });
  }
  expect((await post(board, "screenshot", { format: "svg" })).data).toStartWith("<svg");
});

test("HTTP commands reject malformed envelopes before edits and preserve element extensions", async () => {
  const board = await create();
  expect(await ask("POST", `${base(board)}/clear`, { shorthand: "yes" })).toMatchObject({
    http: 409,
    code: "precondition_required",
  });
  expect(await ask("POST", `${base(board)}/clear`, { force: true, shorthand: "yes" })).toMatchObject({
    http: 400,
    code: "invalid",
    message: "shorthand must be boolean",
  });
  for (const action of ["tx", "add"]) {
    for (const invalid of [
      { id: "  " },
      { id: "x".repeat(129) },
      { id: 1 },
      { ifRev: "0" },
      { ifRev: -1 },
      { ifRev: 0.5 },
      { ifRev: Number.MAX_SAFE_INTEGER + 1 },
      { ifEpoch: "" },
      { ifEpoch: null },
      { force: "false" },
      { shorthand: null },
      { dryRun: 0 },
    ]) {
      const response = await post(board, action, {
        element: rect("e"),
        ops: [{ op: "delete", ids: ["e"] }],
        ...invalid,
      });
      expect(response).toMatchObject({ http: 400, code: "invalid" });
      expect(response.message).toContain(Object.keys(invalid).join(""));
    }
  }
  expect(await rev(board)).toBe(0);
  const customData = { plugin: { enabled: false, points: [1, 2] } };
  expect(await post(board, "add", { element: rect("e", 0, { customData }), ...(await guards(board)) })).toMatchObject({
    http: 200,
  });
  expect(await get(board, "get?id=e")).toMatchObject({ element: { customData } });
  const ops = [{ op: "delete", ids: ["e"] }];
  expect(await post(board, "tx", { ops, ...(await guards(board)) })).toMatchObject({ http: 200, rev: 2 });
  expect((await get(board, "get?id=e")).http).toBe(404);
});

test("audit, export and search validate parameters before reading data", async () => {
  const board = await create();
  for (const query of ["log?after=bad&after=1", "log?limit=1001", "search?x_min=NaN", "export?portable=no"]) {
    expect((await get(board, query)).http, query).toBe(400);
  }
  expect((await get(board, "log?after=0&after=bad")).http).toBe(200);
});

test("a corrupt stored receipt cannot be blamed on a valid HTTP request", async () => {
  const board = "receipt-corrupt";
  const path = base(board);
  await ask("POST", path, {}, files.origin);
  const body = { id: "retry", element: rect("shape") };
  expect((await ask("POST", path + "/add", body, files.origin)).http).toBe(200);
  const retry = () =>
    agentApi(
      files.boards,
      new Request(files.origin + path + "/add", { method: "POST", body: JSON.stringify(body) }),
      board,
      "add",
    );
  for (const raw of ["{}", "{"]) {
    db.query("UPDATE tx SET ack=? WHERE board=?").run(raw, board);
    await expect(retry()).rejects.toThrow();
  }
});
