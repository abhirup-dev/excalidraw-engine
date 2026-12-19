// File revisions (docs/PROTOCOL-v2.md "Files"): a files row records the revision at which its fileId last pointed at
// new bytes, so a resume delta names exactly the files that changed after `since` (a re-pointed id included, even
// when no element changed) and a live delta names the files re-pointed since the previous revision.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import type { ServerMessage } from "../src/protocol/index.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";

const dir = mkdtempSync(join(tmpdir(), "v2-files-"));
const db = openDatabase(join(dir, "boards.db"));
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const blobs = new BlobStore(db, join(dir, "blobs"));
const reg = new Registry(
  (raw) => prepareElements(raw),
  () => {},
  undefined,
  undefined,
  undefined,
  { store: new SqliteStore(db), blobs },
);

const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
type Delta = Extract<ServerMessage, { type: "delta" }>;

function client(id: string) {
  const inbox: ServerMessage[] = [];
  const sub: V2Sub = { client: { id, kind: "web" }, actor: { kind: "human" }, send: (d) => inbox.push(JSON.parse(d)) };
  return { sub, inbox, deltas: () => inbox.filter((m): m is Delta => m.type === "delta") };
}

let n = 0;
const create = (sub: V2Sub, element: object) =>
  reg.v2Transact(sub, { type: "tx", board: "img", id: `t${++n}`, ops: [{ op: "create", element: element as never }] });
const rect = (id: string) => complete({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);

async function resume(rev: number): Promise<Delta> {
  const c = client(`resume-${rev}-${++n}`);
  const row = reg.get("img").canon.board("img");
  await reg.v2Subscribe(c.sub, "img", { epoch: row?.epoch as string, rev });
  const [first] = c.inbox;
  expect(first?.type).toBe("delta");
  return first as Delta;
}

test("files carry their revision; resume and live deltas name only files changed since", async () => {
  const writer = client("writer");
  const watcher = client("watcher");
  await reg.v2Subscribe(writer.sub, "img", undefined, true);
  await reg.v2Subscribe(watcher.sub, "img", undefined, true);

  // An upload before the first commit records revision 1, the commit that brings the image.
  const one = blobs.put(png(1), "image/png");
  expect(blobs.attach("img", "f1", one.hash).rev).toBe(1);
  const image = complete({ id: "pic", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f1" }, 1);
  await create(writer.sub, { ...image, status: "saved" });
  expect(watcher.deltas().at(-1)?.files).toEqual({ f1: { hash: one.hash, mime: "image/png", size: 9 } });

  await create(writer.sub, rect("r2"));
  expect(watcher.deltas().at(-1)?.files).toEqual({});

  // Nothing changed after 2: no files, though the board has one.
  expect((await resume(2)).files).toEqual({});
  expect(Object.keys((await resume(0)).files)).toEqual(["f1"]);

  // Re-pointing f1 at new bytes, with no element changing, reaches a resume from 2 and the next live delta.
  const two = blobs.put(png(2), "image/png");
  expect(blobs.attach("img", "f1", two.hash).rev).toBe(3);
  const resumed = await resume(2);
  expect(resumed.elements).toEqual([]);
  expect(resumed.files).toEqual({ f1: { hash: two.hash, mime: "image/png", size: 9 } });
  await create(writer.sub, rect("r3"));
  expect(watcher.deltas().at(-1)?.files).toEqual({ f1: { hash: two.hash, mime: "image/png", size: 9 } });
  expect((await resume(3)).files).toEqual({});

  // The same bytes again change nothing.
  expect(blobs.attach("img", "f1", two.hash).rev).toBe(3);
  await create(writer.sub, rect("r4"));
  expect(watcher.deltas().at(-1)?.files).toEqual({});
  expect(blobs.files("img", 2).map((f) => f.fileId)).toEqual(["f1"]);
  expect(blobs.files("img", 3)).toEqual([]);
});

test("a v2 transaction carrying inline image data is nacked and stores nothing (eng-2xt.3.18)", async () => {
  const c = client("inline");
  await reg.v2Subscribe(c.sub, "img", undefined, true);
  const before = reg.get("img").canon.board("img")?.rev;
  const dataURL = `data:image/png;base64,${Buffer.from(png(7)).toString("base64")}`;
  const pic = complete({ id: "inline-pic", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f7" }, 1);
  const agentFile = { id: "f7", mimeType: "image/png", dataURL, created: 1 };
  const created = await reg.v2Transact(c.sub, {
    type: "tx",
    board: "img",
    id: "inline-create",
    ops: [{ op: "create", element: { ...pic, status: "saved", customData: { agentFile } } as never }],
  });
  expect(created).toMatchObject({ type: "nack", code: "invalid", id: "inline-create" });
  expect((created as { message: string }).message).toContain("inline-pic");
  const set = await reg.v2Transact(c.sub, {
    type: "tx",
    board: "img",
    id: "inline-set",
    ops: [{ op: "set", id: "pic", fields: { customData: { agentFile } } }],
  });
  expect(set).toMatchObject({ type: "nack", code: "invalid" });
  expect(reg.get("img").canon.board("img")?.rev).toBe(before);
  expect(reg.get("img").canon.element("img", "inline-pic")).toBeNull();
  expect(blobs.file("img", "f7")).toBeNull();
});

test("portable CLI import preserves raster bytes and diagram blocks or rejects the entire scene", async () => {
  const { startEngine } = await import("./support/v2-engine.ts");
  const engine = startEngine(reg);
  try {
    const target = engine.url.replace("ws:", "http:").slice(0, -3);
    const run = async (...args: string[]) => {
      const p = Bun.spawn(
        [process.execPath, "cli/board.ts", "--target", target, "--board", "portable", "--json", ...args],
        { stdout: "pipe", stderr: "pipe" },
      );
      const stdout = await new Response(p.stdout).text();
      return { code: await p.exited, stdout, err: await new Response(p.stderr).text() };
    };
    expect((await run("create")).code).toBe(0);
    const image = { id: "pic", type: "image", fileId: "png", x: 0, y: 0, width: 12, height: 12 };
    const block = { id: "flow", source: "flowchart LR\nA-->B", x: 0, y: 200, members: ["flow:a"] };
    const file = {
      id: "png",
      mimeType: "image/png",
      created: 1,
      dataURL: "data:image/png;base64," + Buffer.from(png(1)).toString("base64"),
    };
    const scene = { elements: [image, rect("flow:a")], files: { png: file }, herdrDraw: { blocks: [block] } };
    const put = (value: object, ...args: string[]) => run("import", JSON.stringify(value), "--force", ...args);
    expect((await put(scene, "--dry-run")).code).toBe(0);
    expect(blobs.file("portable", "png")).toBeNull();
    const ok = await put(scene);
    expect(ok.code, ok.err).toBe(0);
    const exported = JSON.parse((await run("export")).stdout);
    expect(exported).toMatchObject({ rev: 1, files: { png: { dataURL: file.dataURL } }, blocks: [block] });
    expect((await put({ elements: [image] })).code).not.toBe(0);
    expect((await put({ ...scene, files: { png: { ...file, dataURL: "data:image/png;base64,YmFk" } } })).code).not.toBe(
      0,
    );
    expect(JSON.parse((await run("export")).stdout)).toEqual(exported);
    expect((await run("snapshot", "saved")).code).toBe(0);
    expect((await run("clear", "--force")).code).toBe(0);
    expect((await run("restore", "saved", "--force")).code).toBe(0);
    expect(JSON.parse((await run("export")).stdout)).toMatchObject({
      files: { png: { dataURL: file.dataURL } },
      blocks: [block],
    });
    const bytes = Buffer.alloc(4690248);
    bytes.set(png(77));
    const path = join(dir, "large.excalidraw");
    const dataURL = "data:image/png;base64," + bytes.toString("base64");
    await Bun.write(path, JSON.stringify({ ...scene, files: { png: { ...file, dataURL } } }));
    const upload = await run("import", path, "--force");
    expect(upload.code, upload.err + upload.stdout.slice(0, 200)).toBe(0);
    const portable = await run("export");
    expect(portable.stdout.length).toBeGreaterThan(4 * 1024 * 1024);
    await Bun.write(path, portable.stdout);
    expect((await run("clear", "--force")).code).toBe(0);
    expect((await run("import", path, "--force")).code).toBe(0);
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    expect(blobs.file("portable", "png")?.hash).toBe(hash);
    const rev = reg.revision("portable")?.rev;
    await Bun.write(
      path,
      JSON.stringify({ elements: [], files: { png: { ...file, dataURL: "a".repeat(32 * 1024 * 1024) } } }),
    );
    const huge = await run("import", path, "--force");
    expect(huge.code).not.toBe(0);
    expect(huge.err + huge.stdout).toContain("too_large");
    expect(reg.revision("portable")?.rev).toBe(rev);
    expect(blobs.file("portable", "png")?.hash).toBe(hash);
  } finally {
    engine.stop();
  }
});

test("named snapshots pin their image hashes across replacement, GC and engine reload", async () => {
  const id = "pin";
  await reg.lifecycle(id, "create");
  const live = reg.get(id);
  const who = { client: "test", actor: { kind: "agent" } };
  const first = await live.publishFile("f", png(123), "image/png", who);
  const pic = complete({ id: "photo", type: "image", fileId: "f", x: 0, y: 0, width: 12, height: 12 }, 1);
  const tx = await reg.v2Transact(client("snap").sub, {
    type: "tx",
    board: id,
    id: "snap",
    ops: [
      { op: "create", element: pic as never },
      { op: "snapshot.save", name: "before" },
    ],
  });
  expect(tx.type).toBe("ack");
  await live.publishFile("f", png(124), "image/png", who);
  blobs.gc();
  expect(blobs.get(first.hash)).toEqual(png(123));
  const reloaded = new Registry(
    (raw) => prepareElements(raw),
    () => {},
    undefined,
    undefined,
    undefined,
    { store: new SqliteStore(db), blobs },
  );
  const { agentApi } = await import("../src/sidecar/agent-api.ts");
  const res = await agentApi(
    reloaded,
    new Request("http://localhost", {
      method: "POST",
      body: JSON.stringify({ id: "restore", name: "before", force: true }),
    }),
    id,
    "restore-snapshot",
  );
  expect(res.status).toBe(200);
  expect(blobs.file(id, "f")?.hash).toBe(first.hash);
});

test("image-only portable replacement and snapshot restore publish once and survive reload", async () => {
  const { agentApi } = await import("../src/sidecar/agent-api.ts");
  const id = "file-only";
  await reg.lifecycle(id, "create");
  const send = async (action: string, body: object) => {
    const response = await agentApi(
      reg,
      new Request("http://localhost", { method: "POST", body: JSON.stringify({ force: true, ...body }) }),
      id,
      action,
    );
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    return data;
  };
  const scene = (n: number) => ({
    elements: [{ id: "pic", type: "image", fileId: "f", x: 0, y: 0, width: 12, height: 12 }],
    files: {
      f: {
        id: "f",
        mimeType: "image/png",
        created: 1,
        dataURL: "data:image/png;base64," + Buffer.from(png(n)).toString("base64"),
      },
    },
  });
  await send("import", { id: "seed", ...scene(1) });
  await send("snapshot", { id: "save", name: "saved" });
  const peer = client("watch");
  await reg.v2Subscribe(peer.sub, id);
  const original = blobs.file(id, "f")!.hash;
  const exported = reg.get(id).agentState(undefined, true);
  const replace = { ...exported, id: "replace", files: scene(2).files };
  await send("import", { ...replace, dryRun: true });
  expect(blobs.file(id, "f")!.hash).toBe(original);
  expect(await send("import", replace)).toMatchObject({ rev: 3 });
  expect(await send("import", replace)).toMatchObject({ rev: 3, duplicate: true });
  const next = blobs.file(id, "f")!.hash;
  expect(next).not.toBe(original);
  const restore = { id: "restore", name: "saved" };
  expect(await send("restore-snapshot", restore)).toMatchObject({ rev: 4 });
  expect(await send("restore-snapshot", restore)).toMatchObject({ rev: 4, duplicate: true });
  expect(peer.deltas().map((d) => d.files.f?.hash)).toEqual([next, original]);
  const reopened = openDatabase(join(dir, "boards.db"));
  try {
    expect(new SqliteStore(reopened).board(id)?.rev).toBe(4);
    expect(new BlobStore(reopened, join(dir, "blobs")).file(id, "f")?.hash).toBe(original);
  } finally {
    reopened.close();
  }
});

test("an offline create after upload collection requires re-upload and can retry", async () => {
  const c = client("expired");
  const board = "expired";
  await reg.v2Subscribe(c.sub, board, undefined, true);
  const file = blobs.put(png(88), "image/png");
  blobs.attach(board, "late", file.hash, 1);
  await reg.v2Transact(c.sub, { type: "tx", board, id: "advance", ops: [{ op: "create", element: rect("box") }] });
  blobs.collect(Date.now() + 2 * 86400000);
  expect(blobs.file(board, "late")).toBeNull();
  const image = complete({ id: "latepic", type: "image", fileId: "late", x: 0, y: 0, width: 10, height: 10 }, 1);
  const submit = () =>
    reg.v2Transact(c.sub, { type: "tx", board, id: "offline", ops: [{ op: "create", element: image }] });
  expect(await submit()).toMatchObject({ type: "nack", message: expect.stringMatching(/upload/i) });
  expect(reg.revision(board)?.rev).toBe(1);
  blobs.attach(board, "late", blobs.put(png(88), "image/png").hash, 2);
  expect(await submit()).toMatchObject({ type: "ack", rev: 2 });
  expect(await submit()).toMatchObject({ type: "ack", duplicate: true });
});

test("a rejected offline image edit is saved in recovery before resync", async () => {
  const { startEngine, until } = await import("./support/v2-engine.ts");
  const { Session } = await import("../client/session.ts");
  const { Outbox, MemoryStorage } = await import("../client/outbox.ts");
  const engine = startEngine(reg);
  const storage = new MemoryStorage();
  const outbox = await Outbox.open(storage, "image");
  let warning = "";
  const session = new Session({
    url: engine.url,
    board: "expired-session",
    create: true,
    client: { id: "offline", kind: "web" },
    outbox,
    onNack: (n) => {
      warning = n.message;
    },
  });
  try {
    session.start();
    await until(() => session.status.state === "live", "connected");
    session.transact([
      {
        op: "create",
        element: complete({ id: "offline", type: "image", fileId: "gone", x: 0, y: 0, width: 10, height: 10 }, 1),
      },
    ]);
    await until(() => storage.recoveries.length, "saved");
    expect(warning).toMatch(/Upload the image again/);
    expect(storage.recoveries[0]?.txs[0]?.ops[0]).toMatchObject({ element: { fileId: "gone" } });
    expect(reg.revision("expired-session")?.rev).toBe(0);
  } finally {
    session.stop();
    engine.stop();
  }
});
