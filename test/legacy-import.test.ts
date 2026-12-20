import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { applyTx, MAX_OPS } from "../src/core/tx.ts";
import { convertRawElements, importSavedBoard, type LegacyBoard, verifyImport } from "../src/legacy/convert.ts";
import { legacyBoards, enginePrepare as prepare, runImport } from "../src/legacy-import.ts";
import { type CanonicalElement, elementProblems, SHORTHAND_FIELDS } from "../src/protocol/index.ts";
import { BoardSaver } from "../src/sidecar/save.ts";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tempDir = () => {
  const r = mkdtempSync(join(tmpdir(), "legacy-import-"));
  roots.push(r);
  return r;
};

// A real 1x1 PNG.
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const agentFile = (id: string, dataURL = PNG) => ({
  id,
  mimeType: dataURL.slice(5, dataURL.indexOf(";")),
  dataURL,
  created: 5,
});
const image = (id: string, fileId: string, dataURL = PNG) => ({
  id,
  type: "image",
  x: 500,
  y: 0,
  width: 40,
  height: 40,
  fileId,
  customData: { agentFile: agentFile(fileId, dataURL) },
});

/** Agent shorthand, as the v1 engine saved it in herdrDraw.rawElements. */
const shorthand = [
  { id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, label: { text: "Hello" } },
  { id: "other", type: "ellipse", x: 400, y: 0, width: 100, height: 60 },
  { id: "link", type: "arrow", x: 0, y: 0, start: { id: "box" }, end: { id: "other" }, label: { text: "go" } },
];

const scene = (herdrDraw: object | undefined, elements: object[] = [], files?: object) => ({
  type: "excalidraw",
  version: 2,
  source: "test",
  elements,
  appState: {},
  ...(files ? { files } : {}),
  ...(herdrDraw ? { herdrDraw } : {}),
});
const write = (dir: string, id: string, data: unknown) =>
  writeFileSync(join(dir, `${id}.excalidraw`), typeof data === "string" ? data : JSON.stringify(data));
const fixture = readFileSync(join(import.meta.dir, "fixtures/base.excalidraw"), "utf8");

function target() {
  const root = tempDir();
  const db = openDatabase(join(root, "boards.db"));
  const store = new SqliteStore(db);
  const blobs = new BlobStore(db, join(root, "blobs"));
  return { root, db, store, blobs };
}
const load = (dir: string, id: string) => new BoardSaver(dir).load(id) as LegacyBoard;
const live = (store: SqliteStore, board: string) =>
  new Map(store.elements(board).map((s) => [s.element.id, s.element]));
const clean = (els: Iterable<CanonicalElement>) => {
  for (const e of els) {
    expect(elementProblems(e), e.id).toEqual([]);
    for (const k of SHORTHAND_FIELDS) expect(k in e, `${e.id}.${k}`).toBe(false);
    expect(JSON.stringify(e)).not.toContain("agentFile");
  }
};
const hashes = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((f) => [
        f,
        createHash("sha256")
          .update(readFileSync(join(dir, f)))
          .digest("hex"),
      ]),
  );

test("shorthand: labels become <id>-label text, arrows get bindings, counts match a whole-scene convert", async () => {
  const src = tempDir();
  write(src, "short", scene({ rawElements: shorthand }));
  const { store, blobs } = target();
  const saved = load(src, "short");
  const r = await importSavedBoard({ store, blobs }, "short", saved, prepare);
  expect(r).toMatchObject({ board: "short", raw: 3, elements: 5, status: "imported", blocks: 0, snapshots: 0 });
  const els = live(store, "short");
  expect([...els.keys()].sort()).toEqual(["box", "box-label", "link", "link-label", "other"]);
  expect(els.get("box-label")).toMatchObject({ type: "text", text: "Hello", containerId: "box" });
  expect(els.get("link")?.startBinding).toMatchObject({ elementId: "box" });
  expect(els.get("link")?.endBinding).toMatchObject({ elementId: "other" });
  expect(els.get("other")?.boundElements).toEqual([{ id: "link", type: "arrow" }]);
  clean(els.values());
  const tx = store.db.query("SELECT client, actor FROM tx WHERE board = 'short'").all();
  expect(tx).toEqual([{ client: "import", actor: '{"kind":"import"}' }]);
  expect(await verifyImport(store, "short", saved, prepare, blobs)).toMatchObject({
    expected: 5,
    imported: 5,
    ok: true,
  });
}, 30_000);

test("editor-native raw elements with inline images: images move to blobs, nothing keeps agentFile", async () => {
  const src = tempDir();
  const plain = JSON.parse(fixture);
  // The v1 engine's own save of an editor board: complete elements, the image inline as customData.agentFile.
  const raw = plain.elements.map((e: { type: string; fileId: string }) =>
    e.type === "image" ? { ...e, customData: { agentFile: plain.files[e.fileId] } } : e,
  );
  write(src, "native", scene({ rawElements: raw, blocks: plain.herdrDraw.blocks }, plain.elements));
  const { store, blobs } = target();
  const saved = load(src, "native");
  const r = await importSavedBoard({ store, blobs }, "native", saved, prepare);
  expect(r).toMatchObject({ raw: 16, elements: 16, blocks: 1, files: 1, status: "imported" });
  const els = live(store, "native");
  clean(els.values());
  // Editor-authored fields survive: same ids, z-order and bindings as the file.
  for (const e of plain.elements) {
    expect(els.get(e.id)?.index, e.id).toBe(e.index);
    expect(els.get(e.id)?.type).toBe(e.type);
  }
  const file = blobs.file("native", "file-logo-png");
  expect(file?.mime).toBe("image/png");
  expect(blobs.get(file?.hash as string)?.length).toBeGreaterThan(0);
  expect(store.blocks("native").map((b) => b.id)).toEqual(["flow"]);
  expect((await verifyImport(store, "native", saved, prepare, blobs)).ok).toBe(true);
}, 30_000);

test("a legacy plain scene (no rawElements) imports its elements, block and `files` image", async () => {
  const src = tempDir();
  writeFileSync(join(src, "plain.excalidraw"), fixture);
  const { store, blobs } = target();
  const saved = load(src, "plain");
  const r = await importSavedBoard({ store, blobs }, "plain", saved, prepare);
  expect(r).toMatchObject({ raw: 16, elements: 16, blocks: 1, files: 1, snapshots: 0 });
  expect(blobs.file("plain", "file-logo-png")).not.toBeNull();
  clean(live(store, "plain").values());
  expect(await verifyImport(store, "plain", saved, prepare, blobs)).toMatchObject({
    expected: 16,
    imported: 16,
    ok: true,
  });

  // Same count, different content: verification compares ids, types and geometry too.
  const [first, second] = [...live(store, "plain").values()];
  const moved = applyTx(store, "plain", {
    id: "drift",
    ops: [
      { op: "set", id: (first as CanonicalElement).id, fields: { x: (first as CanonicalElement).x + 40 } },
      { op: "delete", ids: [(second as CanonicalElement).id] },
      { op: "create", element: { ...(second as CanonicalElement), id: "stranger" } },
    ],
  });
  expect(moved.ok).toBe(true);
  const drift = await verifyImport(store, "plain", saved, prepare, blobs);
  expect(drift).toMatchObject({ expected: 16, imported: 16, ok: false });
  expect(drift.problems).toEqual(
    expect.arrayContaining([
      expect.stringContaining(`${(first as CanonicalElement).id}: x `),
      `${(second as CanonicalElement).id}: missing from the store`,
      "stranger: in the store but not expected",
    ]),
  );
}, 30_000);

test("blocks and snapshots: snapshot content is canonical, keeps createdAt, images in snapshots go to blobs", async () => {
  const src = tempDir();
  const block = { id: "flow", source: "flowchart LR\nA-->B", x: 0, y: 200, members: ["flow:a"] };
  const createdAt = "2026-01-02T03:04:05.000Z";
  write(
    src,
    "snaps",
    scene({
      rawElements: [...shorthand, { id: "flow:a", type: "rectangle", x: 0, y: 200, width: 50, height: 50 }],
      blocks: [block],
      snapshots: [
        { name: "first", createdAt, elements: [shorthand[0], image("snap-pic", "snap-file")], blocks: [block] },
        { name: "empty", createdAt: "not a date", elements: [] },
      ],
    }),
  );
  const { store, blobs } = target();
  const r = await importSavedBoard({ store, blobs }, "snaps", load(src, "snaps"), prepare, { now: () => 42 });
  expect(r).toMatchObject({ elements: 6, blocks: 1, snapshots: 2, status: "imported" });
  expect(store.blocks("snaps")).toEqual([block]);
  const first = store.snapshot("snaps", "first");
  expect(first?.createdAt).toBe(Date.parse(createdAt));
  expect(first?.rev).toBe(r.rev);
  expect(first?.blocks).toEqual([block]);
  expect(first?.elements.map((e) => e.id).sort()).toEqual(["box", "box-label", "snap-pic"]);
  clean(first?.elements ?? []);
  expect(blobs.file("snaps", "snap-file")).toBeNull();
  blobs.collect();
  expect(blobs.snapshotFile("snaps", "first", "snap-file")?.mime).toBe("image/png");
  expect(store.snapshot("snaps", "empty")).toMatchObject({ createdAt: 42, elements: [] });
}, 30_000);

test("convertRawElements: a raw scene to canonical elements, with or without blobs", async () => {
  const bare = await convertRawElements([...shorthand, image("pic", "pic-file")], prepare);
  expect(bare.map((e) => e.id).sort()).toEqual(["box", "box-label", "link", "link-label", "other", "pic"]);
  expect(bare.find((e) => e.id === "pic")?.customData).toBeDefined(); // no blob store: left inline
  const { store, blobs } = target();
  store.createBoard("c", { now: 1 });
  const detached = await convertRawElements([image("pic", "pic-file")], prepare, { blobs, board: "c" });
  clean(detached);
  expect(blobs.file("c", "pic-file")).not.toBeNull();
}, 30_000);

test("re-run skips; replace re-imports in one atomic step", async () => {
  const src = tempDir();
  write(src, "again", scene({ rawElements: shorthand }));
  write(src, "nothing", scene(undefined));
  const { store, blobs } = target();
  const saved = load(src, "again");
  const first = await importSavedBoard({ store, blobs }, "again", saved, prepare);
  expect((await importSavedBoard({ store, blobs }, "again", saved, prepare)).status).toBe("skipped");
  await importSavedBoard({ store, blobs }, "nothing", load(src, "nothing"), prepare);
  expect((await importSavedBoard({ store, blobs }, "nothing", load(src, "nothing"), prepare)).status).toBe("skipped");
  expect(store.board("again")?.rev).toBe(first.rev);

  write(src, "again", scene({ rawElements: shorthand.slice(0, 2) }));
  const replaced = await importSavedBoard({ store, blobs }, "again", load(src, "again"), prepare, { replace: true });
  expect(replaced).toMatchObject({ status: "replaced", elements: 3 });
  expect(replaced.rev).toBe(first.rev + 1);
  expect([...live(store, "again").keys()].sort()).toEqual(["box", "box-label", "other"]);
  // The old arrow is a tombstone now, not gone.
  expect(store.element("again", "link")?.element.isDeleted).toBe(true);
}, 30_000);

test("a big board commits in MAX_OPS chunks; a failure after the first chunk leaves nothing behind", async () => {
  const src = tempDir();
  const many = Array.from({ length: MAX_OPS + 5 }, (_, i) => ({
    id: `r${i}`,
    type: "rectangle",
    x: (i % 50) * 30,
    y: Math.floor(i / 50) * 30,
    width: 20,
    height: 20,
  }));
  // The snapshot's image is detached last, after both element transactions ran.
  write(
    src,
    "big",
    scene({
      rawElements: many,
      snapshots: [{ name: "s", createdAt: "2026-01-01T00:00:00Z", elements: [image("p", "p-file")] }],
    }),
  );
  const { store, blobs } = target();
  const saved = load(src, "big");
  const failing = Object.create(blobs, {
    put: {
      value: () => {
        throw new Error("disk full");
      },
    },
  }) as BlobStore;
  await expect(importSavedBoard({ store, blobs: failing }, "big", saved, prepare)).rejects.toThrow("disk full");
  expect(store.board("big")).toBeNull();
  expect(store.db.query("SELECT (SELECT count(*) FROM elements) + (SELECT count(*) FROM tx) AS n").get()).toEqual({
    n: 0,
  });

  const ok = await importSavedBoard({ store, blobs }, "big", saved, prepare);
  expect(ok).toMatchObject({ elements: MAX_OPS + 5, snapshots: 1, rev: 2, status: "imported" });
  expect(store.db.query("SELECT count(*) AS n FROM tx WHERE board = 'big'").get()).toEqual({ n: 2 });
}, 60_000);

test("unsupported images abort the board import", async () => {
  const src = tempDir();
  write(
    src,
    "svg",
    scene({ rawElements: [...shorthand, image("pic", "svg-file", "data:image/svg+xml;base64,PHN2Zy8+")] }),
  );
  const { store, blobs } = target();
  const saved = load(src, "svg");
  await expect(importSavedBoard({ store, blobs }, "svg", saved, prepare)).rejects.toThrow("unsupported");
  expect(store.board("svg")).toBeNull();
}, 30_000);

test("a broken snapshot cannot borrow live bytes with the same file id", async () => {
  const src = tempDir();
  write(
    src,
    "photo",
    scene({
      rawElements: [image("now", "same")],
      snapshots: [
        {
          name: "past",
          createdAt: "2026-01-01",
          elements: [image("then", "same", "data:image/svg+xml;base64,PHN2Zy8+")],
        },
      ],
    }),
  );
  const { store, blobs } = target();
  await expect(importSavedBoard({ store, blobs }, "photo", load(src, "photo"), prepare)).rejects.toThrow("unsupported");
  expect(store.board("photo")).toBeNull();
  expect(blobs.snapshotFile("photo", "past", "same")).toBeNull();
}, 30_000);

test("runImport: every board in a directory, malformed files reported, sources byte-identical", async () => {
  const src = tempDir();
  write(src, "short", scene({ rawElements: shorthand }));
  writeFileSync(join(src, "plain.excalidraw"), fixture);
  write(src, "broken", "{ not json");
  write(src, "notascene", { type: "something-else" });
  writeFileSync(join(src, "notes.txt"), "ignored");
  writeFileSync(join(src, ".hidden.excalidraw"), "{}"); // not a valid board id: ignored
  const before = hashes(src);
  expect(legacyBoards(src)).toEqual(["broken", "notascene", "plain", "short"]);
  const storeDir = join(tempDir(), "store");
  const report = await runImport(
    { from: src, replace: false, dryRun: false, json: false, store: storeDir },
    {
      storeDir: "/nonexistent",
      boardsDir: join(src, "never"),
    },
  );
  expect(report.ok).toBe(false);
  const by = Object.fromEntries(report.boards.map((b) => [b.board, b]));
  expect(by.short).toMatchObject({ ok: true, status: "imported", expected: 5, elements: 5 });
  expect(by.plain).toMatchObject({ ok: true, expected: 16, elements: 16, files: 1, blocks: 1 });
  expect(by.broken?.ok).toBe(false);
  expect(by.broken?.errors[0]).toContain("Could not load saved board");
  expect(by.notascene?.ok).toBe(false);
  expect(hashes(src)).toEqual(before);

  // Dry run: same report shape, nothing written anywhere.
  const dry = join(tempDir(), "dry");
  const d = await runImport(
    { from: src, board: "short", replace: false, dryRun: true, json: false, store: dry },
    {
      storeDir: dry,
      boardsDir: src,
    },
  );
  expect(d.boards).toEqual([expect.objectContaining({ board: "short", ok: true, elements: 5 })]);
  expect(() => readdirSync(dry)).toThrow();
}, 60_000);

test("CLI: excalidraw import --from <dir> end to end, re-runnable, refuses while the engine holds the lock", async () => {
  const root = tempDir();
  const src = join(root, "old-boards");
  mkdirSync(src);
  write(src, "short", scene({ rawElements: shorthand }));
  writeFileSync(join(src, "plain.excalidraw"), fixture);
  const before = hashes(src);
  const boardsDir = join(root, "state/boards");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    AGENT_BOARDS_CONFIG: join(root, "missing-config.toml"),
    AGENT_BOARDS_STORE_DIR: join(root, "store"),
    AGENT_BOARDS_LINKS_DB: join(root, "links.sqlite"),
    HERDR_DRAW_BOARDS: boardsDir,
    HERDR_DRAW_LOGS: join(root, "logs"),
  };
  const cli = join(import.meta.dir, "../cli/excalidraw.ts");
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, cli, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { out, err, code };
  };

  const r = await run("import", "--from", src);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toMatch(/^short\s+3\s+5\s+5\s+0\s+0\s+0\s+imported$/m);
  expect(r.out).toContain("2 board(s)");
  expect(r.out).toContain(`Reviews in ${join(root, "links.sqlite")} were not imported.`);
  expect(readdirSync(root)).not.toContain("links.sqlite");

  const again = await run("import", "--from", src, "--json");
  expect(again.code).toBe(0);
  const report = JSON.parse(again.out);
  expect(report.boards.map((b: { status: string }) => b.status)).toEqual(["skipped", "skipped"]);
  expect(report.boards.every((b: { ok: boolean }) => b.ok)).toBe(true);

  const one = await run("import", "--from", src, "--board", "short", "--replace", "--json");
  expect(one.code).toBe(0);
  expect(JSON.parse(one.out).boards).toEqual([expect.objectContaining({ board: "short", status: "replaced" })]);

  // A malformed file fails only itself, with a non-zero exit.
  write(src, "broken", "{");
  const bad = await run("import", "--from", src);
  expect(bad.code).toBe(1);
  expect(bad.out).toMatch(/^broken\s.*FAILED$/m);
  expect(bad.out).toContain("1 failed");

  // While a live engine holds the store's lock, importing into it is refused; --store elsewhere is fine.
  const lock = { pid: process.pid, port: 1, version: "t", git: "t", startedAt: "t" };
  writeFileSync(join(root, "store", ".engine.lock"), JSON.stringify(lock));
  const locked = await run("import", "--from", src, "--board", "short");
  expect(locked.code).toBe(1);
  expect(locked.err).toContain("The board engine is running");
  const elsewhere = await run("import", "--from", src, "--board", "short", "--store", join(root, "other"));
  expect(elsewhere.code).toBe(0);

  expect((await run("import")).err).toContain("Usage: excalidraw import --from");
  rmSync(join(src, "broken.excalidraw"));
  expect(hashes(src)).toEqual(before);
}, 120_000);

test("ordinary import saves rejected image bytes and reason", async () => {
  const from = tempDir(),
    storeDir = tempDir();
  const dataURL = "data:image/png;base64,!!!";
  writeFileSync(
    join(from, "photo.excalidraw"),
    JSON.stringify({ type: "excalidraw", version: 2, elements: [image("pic", "file", dataURL)] }),
  );
  const result = await runImport({ from, replace: false, dryRun: false, json: false }, { boardsDir: from, storeDir });
  expect(result.boards[0]?.ok).toBe(false);
  expect(await Bun.file(join(storeDir, "rejected", "photo.json")).json()).toMatchObject({
    rejected: [{ fileId: "file", file: { dataURL }, reason: expect.stringContaining("base64") }],
  });
});

test("different snapshot bytes never replace the live image and survive tombstone collection", async () => {
  const src = tempDir();
  write(
    src,
    "split",
    scene({
      rawElements: [image("live", "same")],
      snapshots: [
        {
          name: "past",
          createdAt: "2026-01-01",
          elements: [image("past", "same", "data:image/gif;base64,R0lGODlhAQABAAAAADs=")],
        },
      ],
    }),
  );
  const { store, blobs } = target();
  await importSavedBoard({ store, blobs }, "split", load(src, "split"), prepare);
  const current = blobs.file("split", "same")!;
  const historical = blobs.snapshotFile("split", "past", "same")!;
  expect(current.mime).toBe("image/png");
  expect(historical.mime).toBe("image/gif");
  const later = Date.now() + 86401000;
  blobs.collect(later);
  expect(blobs.get(current.hash)).toBeTruthy();
  expect(applyTx(store, "split", { id: "del", ops: [{ op: "delete", ids: ["live"] }] }).ok).toBe(true);
  blobs.collect(later);
  expect(blobs.get(current.hash)).toBeTruthy();
  store.purgeTombstones("split", later);
  blobs.collect(later);
  expect(blobs.file("split", "same")).toBeNull();
  expect(blobs.get(current.hash)).toBeNull();
  expect(blobs.get(historical.hash)).toBeTruthy();
});
