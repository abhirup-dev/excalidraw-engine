import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, readBackup, restore } from "../src/backup.ts";
import {
  BACKUP_FORMAT,
  lockOwnerSchema,
  type Manifest,
  parseBackupManifest,
  restoreJournalSchema,
} from "../src/backup-schema.ts";
import { acquireLock, liveLockOwner, lockPath, readLock, restoreJournal } from "../src/sidecar/lock.ts";
import { BoardSaver } from "../src/sidecar/save.ts";
import { FIXTURE_BOARD, REVIEW_PATH, SCENE_PATH } from "./fixtures/base.ts";
import { openStore } from "./support/legacy-reviews.ts";

const scratch = mkdtempSync(join(tmpdir(), "agent-boards-backup-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const quiet = () => {};

function seed(root: string) {
  const paths = { boardsDir: join(root, "boards"), linksDb: join(root, "mobile", "links.sqlite") };
  mkdirSync(paths.boardsDir, { recursive: true });
  // The shared fixture: text, bound arrows, an inline image, a frame, layers and a Mermaid block.
  copyFileSync(SCENE_PATH, join(paths.boardsDir, `${FIXTURE_BOARD}.excalidraw`));
  // A second board with a named snapshot.
  const saver = new BoardSaver(paths.boardsDir, quiet);
  const fixture = saver.load(FIXTURE_BOARD);
  if (!fixture) throw new Error("fixture did not load");
  const elements = [...fixture.elements];
  saver.write("with-snapshot", elements.slice(0, 3), [], {
    snapshots: [{ name: "before", elements: elements.slice(0, 2), createdAt: "2026-12-01T00:00:00.000Z" }],
  });
  // Comments live in the links database.
  mkdirSync(join(root, "mobile"), { recursive: true });
  const store = openStore(paths.linksDb);
  expect(store.write(FIXTURE_BOARD, 0, readFileSync(REVIEW_PATH, "utf8"))).toBe(true);
  store.close();
  return paths;
}

function summary(paths: { boardsDir: string; linksDb: string }) {
  const saver = new BoardSaver(paths.boardsDir, quiet);
  const boards = saver.list(new Set()).map(({ id }) => {
    const b = saver.load(id);
    return { id, elements: b?.elements.length, blocks: b?.blocks.length, snapshots: b?.snapshots.length };
  });
  boards.sort((a, b) => a.id.localeCompare(b.id));
  const store = openStore(paths.linksDb);
  const review = store.read(FIXTURE_BOARD);
  store.close();
  return { boards, review };
}

test("backup and restore round-trip boards, images, blocks, snapshots and comments", async () => {
  const source = seed(join(scratch, "source"));
  const file = join(scratch, "out", "state.tar.gz");
  const manifest = backup(file, source);
  expect(manifest.boards.map((b) => b.path).sort()).toEqual([
    `${FIXTURE_BOARD}.excalidraw`,
    "with-snapshot.excalidraw",
  ]);
  expect(manifest.linksDb).not.toBeNull();

  const target = { boardsDir: join(scratch, "target", "boards"), linksDb: join(scratch, "target", "links.sqlite") };
  const result = await restore(file, target);
  expect(result.previous).toEqual({});
  for (const name of [`${FIXTURE_BOARD}.excalidraw`, "with-snapshot.excalidraw"])
    expect(readFileSync(join(target.boardsDir, name))).toEqual(readFileSync(join(source.boardsDir, name)));
  const before = summary(source);
  const after = summary(target);
  expect(after).toEqual(before);
  expect(after.boards.find((b) => b.id === FIXTURE_BOARD)).toMatchObject({ blocks: 1 });
  expect(after.boards.find((b) => b.id === "with-snapshot")).toMatchObject({ elements: 3, snapshots: 1 });
  expect(JSON.parse(after.review.value ?? "null")).toEqual(JSON.parse(readFileSync(REVIEW_PATH, "utf8")));
  // The fixture's inline image survives.
  const scene = JSON.parse(readFileSync(join(target.boardsDir, `${FIXTURE_BOARD}.excalidraw`), "utf8"));
  expect(Object.keys(scene.files ?? {}).length).toBeGreaterThan(0);
});

test("restore keeps the previous state aside and refuses while an engine holds the state", async () => {
  const source = seed(join(scratch, "source2"));
  const file = join(scratch, "state2.tar.gz");
  backup(file, source);
  const target = { ...seed(join(scratch, "target2")), storeDir: join(scratch, "target2", "store") };
  writeFileSync(join(target.boardsDir, "local-only.excalidraw"), "{}");
  // A live engine (our own pid) owns the target's store.
  mkdirSync(target.storeDir, { recursive: true });
  writeFileSync(lockPath(target.storeDir), JSON.stringify({ pid: process.pid }));
  await expect(restore(file, target)).rejects.toThrow(/Stop it first/);
  rmSync(lockPath(target.storeDir));
  const r = await restore(file, target, new Date("2026-12-19T10:00:00Z"));
  expect(r.previous.boardsDir).toBe(`${target.boardsDir}.pre-restore-2026-12-19T10-00-00-000Z`);
  expect(existsSync(join(r.previous.boardsDir as string, "local-only.excalidraw"))).toBe(true);
  expect(existsSync(join(target.boardsDir, "local-only.excalidraw"))).toBe(false);
  expect(existsSync(r.previous.linksDb as string)).toBe(true);
});

test("a corrupt or foreign archive is rejected before anything is touched", async () => {
  const source = seed(join(scratch, "source3"));
  const file = join(scratch, "state3.tar.gz");
  backup(file, source);
  const { dir } = readBackup(file);
  writeFileSync(join(dir, "boards", `${FIXTURE_BOARD}.excalidraw`), "tampered");
  const bad = join(scratch, "bad.tar.gz");
  Bun.spawnSync(["tar", "-czf", bad, "-C", dir, "."]);
  rmSync(dir, { recursive: true, force: true });
  const target = { boardsDir: join(scratch, "target3", "boards"), linksDb: join(scratch, "target3", "l.sqlite") };
  await expect(restore(bad, target)).rejects.toThrow(/hash mismatch/);
  expect(existsSync(target.boardsDir)).toBe(false);
});

test("the store (boards.db and image blobs) is backed up consistently and restored, previous store kept", async () => {
  const { openDatabase } = await import("../src/core/schema.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { applyTx } = await import("../src/core/tx.ts");
  const { complete } = await import("../src/core/ingest.ts");
  const root = join(scratch, "store-src");
  const paths = { ...seed(root), storeDir: join(root, "store") };
  // A live writer keeps the database open (WAL) while the backup runs.
  const db = openDatabase(join(paths.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  const blobs = new BlobStore(db, join(paths.storeDir, "blobs"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const box = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
  const ack = applyTx(store, "b", { id: "t1", ops: [{ op: "create", element: box }] }, { create: true });
  expect(ack.ok).toBe(true);
  blobs.attach("b", "file-1", blobs.put(new Uint8Array(png), "image/png").hash, 1);

  const file = join(scratch, "out", "store.tar.gz");
  const manifest = backup(file, paths);
  db.close();
  expect(manifest.version).toBe(2);
  expect(manifest.store?.map((f) => f.path)[0]).toBe("boards.db");
  expect(manifest.store?.length).toBe(2);

  const target = { ...seed(join(scratch, "store-dst")), storeDir: join(scratch, "store-dst", "store") };
  mkdirSync(target.storeDir, { recursive: true });
  writeFileSync(join(target.storeDir, "marker"), "old");
  const r = await restore(file, target, new Date("2026-12-19T11:00:00Z"));
  expect(readFileSync(join(r.previous.storeDir as string, "marker"), "utf8")).toBe("old");
  const back = openDatabase(join(target.storeDir, "boards.db"));
  try {
    const restored = new SqliteStore(back);
    expect(restored.board("b")?.rev).toBe(1);
    expect(restored.element("b", "box")?.element.type).toBe("rectangle");
    const file1 = new BlobStore(back, join(target.storeDir, "blobs")).file("b", "file-1");
    expect(file1 && new BlobStore(back, join(target.storeDir, "blobs")).get(file1.hash)?.length).toBe(png.length);
  } finally {
    back.close();
  }
});

// eng-2xt.3.21: a restore starts a new history, and a store-less (v1) backup does not lose to an existing store.
test("after a restore every board has a new epoch and no tx rows, and a resuming v2 client gets a full snapshot", async () => {
  const { openDatabase } = await import("../src/core/schema.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { applyTx } = await import("../src/core/tx.ts");
  const { complete } = await import("../src/core/ingest.ts");
  const { Registry } = await import("../src/sidecar/boards.ts");
  const root = join(scratch, "epoch-src");
  const paths = { ...seed(root), storeDir: join(root, "store") };
  const db = openDatabase(join(paths.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  const box = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
  expect(
    applyTx(store, "b", { id: "t1", client: "c1", ops: [{ op: "create", element: box }] }, { create: true }).ok,
  ).toBe(true);
  const before = store.board("b");
  const file = join(scratch, "epoch.tar.gz");
  backup(file, paths);
  db.close();

  const target = { ...seed(join(scratch, "epoch-dst")), storeDir: join(scratch, "epoch-dst", "store") };
  const r = await restore(file, target);
  expect(r.rotated).toEqual(["b"]);
  const back = openDatabase(join(target.storeDir, "boards.db"));
  try {
    const restored = new SqliteStore(back);
    const row = restored.board("b");
    expect(row?.epoch).not.toBe(before?.epoch);
    expect(row?.rev).toBe(before?.rev as number);
    expect(restored.findTx("b", "c1", "t1")).toBeNull(); // a resend is applied anew, not matched to old history
    // A client that knew the old history asks to resume from it: it gets a full snapshot of the new epoch.
    const boards = new Registry(
      async () => [],
      () => {},
      { store: restored },
    );
    const got: { type: string; epoch?: string }[] = [];
    const sub = {
      client: { id: "c1", kind: "web" as const },
      actor: { kind: "human" as const },
      send: (d: string) => got.push(JSON.parse(d)),
    };
    await boards.v2Subscribe(sub, "b", { epoch: before?.epoch as string, rev: before?.rev as number });
    expect(got[0]).toMatchObject({ type: "snapshot", epoch: row?.epoch });
    const { agentApi } = await import("../src/sidecar/agent-api.ts");
    const url = "http://localhost/v2/boards/b/";
    const stale = await agentApi(
      boards,
      new Request(url + "clear", {
        method: "POST",
        body: JSON.stringify({ id: "stale", ifRev: before?.rev, ifEpoch: before?.epoch }),
      }),
      "b",
      "clear",
    );
    expect(stale.status).toBe(409);
    expect(
      (await agentApi(boards, new Request(url + "changes?since=1&epoch=" + before?.epoch), "b", "changes")).status,
    ).toBe(409);
    expect(restored.board("b")?.rev).toBe(1);
    expect(restored.element("b", "box")?.element.isDeleted).toBeFalsy();
  } finally {
    back.close();
  }
});

test("a backup without a store restored over a store moves it aside and imports the restored boards", async () => {
  const { openDatabase } = await import("../src/core/schema.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const source = seed(join(scratch, "v1-src"));
  const saver = new BoardSaver(source.boardsDir, quiet);
  const photo = saver.load(FIXTURE_BOARD)!.elements.find((e) => e.type === "image")!;
  saver.write("with-snapshot", [], [], {
    snapshots: [{ name: "past", createdAt: "2026-12-01T00:00:00.000Z", elements: [{ ...photo, frameId: null }] }],
  });
  const file = join(scratch, "v1.tar.gz");
  const manifest = backup(file, source); // no storeDir: what a version 1 backup holds
  expect(manifest.store ?? null).toBeNull();

  const target = { ...seed(join(scratch, "v1-dst")), storeDir: join(scratch, "v1-dst", "store") };
  const old = openDatabase(join(target.storeDir, "boards.db"));
  new SqliteStore(old).createBoard("stale", { now: 1 });
  old.close();
  const r = await restore(file, target, new Date("2026-12-19T12:00:00Z"));
  expect(r.previous.storeDir).toBe(`${target.storeDir}.pre-restore-2026-12-19T12-00-00-000Z`);
  expect(r.imported?.ok).toBe(true);
  const back = openDatabase(join(target.storeDir, "boards.db"));
  try {
    const { BlobStore } = await import("../src/core/blobs.ts");
    const blobs = new BlobStore(back, join(target.storeDir, "blobs"));
    const id = photo.fileId as string;
    expect(blobs.file("with-snapshot", id)).toBeNull();
    const pinned = blobs.snapshotFile("with-snapshot", "past", id)!;
    expect(blobs.get(pinned.hash)?.length).toBeGreaterThan(0);
    const ids = new SqliteStore(back).boardList().map((b) => b.id);
    expect(ids).toEqual([FIXTURE_BOARD, "with-snapshot"].sort());
  } finally {
    back.close();
  }
  const kept = openDatabase(join(r.previous.storeDir as string, "boards.db"));
  expect(new SqliteStore(kept).board("stale")).not.toBeNull();
  kept.close();
}, 30_000);

test("restore excludes startup and maintenance across the directory swap and releases after errors", async () => {
  const { runImport } = await import("../src/legacy-import.ts");
  const file = join(scratch, "race.tar.gz");
  backup(file, seed(join(scratch, "race-src")));
  const target = { ...seed(join(scratch, "race-target")), storeDir: join(scratch, "race-target", "store") };
  mkdirSync(target.storeDir);
  const restoring = restore(file, target);
  const path = lockPath(target.storeDir);
  const competitor = () => {
    const release = acquireLock(path, 0);
    release();
  };
  expect(competitor).toThrow(/busy/);
  await expect(
    runImport({ from: target.boardsDir, replace: false, dryRun: false, json: false }, target),
  ).rejects.toThrow(/busy/);
  expect((await restoring).imported?.ok).toBe(true);
  competitor();
  await expect(restore(file + ".missing", target)).rejects.toThrow();
  competitor();
});

test("import holds the guard through asynchronous conversion and releases on failure", async () => {
  const { runImport } = await import("../src/legacy-import.ts");
  const target = { ...seed(join(scratch, "import-race")), storeDir: join(scratch, "import-race", "store") };
  const args = { from: target.boardsDir, board: FIXTURE_BOARD, replace: false, dryRun: false, json: false };
  let checked = false;
  let acquired = false;
  const report = await runImport(args, target, async () => {
    checked = true;
    try {
      const release = acquireLock(lockPath(target.storeDir), 0);
      acquired = true;
      release();
    } catch {}
    throw new Error("conversion failed");
  });
  expect(checked).toBe(true);
  expect(acquired).toBe(false);
  expect(report.ok).toBe(false);
  acquireLock(lockPath(target.storeDir), 0)();
});

test("restore without legacy comments cannot migrate newer destination reviews", async () => {
  const source = seed(join(scratch, "no-reviews"));
  rmSync(source.linksDb);
  const file = join(scratch, "no-reviews.tar.gz");
  expect(backup(file, source).linksDb).toBeNull();
  const target = seed(join(scratch, "newer-reviews"));
  const original = summary(target).review;
  const result = await restore(file, target);
  expect(existsSync(target.linksDb)).toBe(false);
  expect(summary({ ...target, linksDb: result.previous.linksDb! }).review).toEqual(original);
});

for (const failure of ["migration", "import"])
  test("failed " + failure + " preserves the complete live store and legacy state", async () => {
    const { openDatabase } = await import("../src/core/schema.ts");
    const { SqliteStore } = await import("../src/core/store.ts");
    const { BlobStore } = await import("../src/core/blobs.ts");
    const root = join(scratch, "fail-" + failure);
    const target = { ...seed(root), storeDir: join(root, "store") };
    const original = summary(target);
    const db = openDatabase(join(target.storeDir, "boards.db"));
    new SqliteStore(db).createBoard("original", { now: 1 });
    const blobs = new BlobStore(db, join(target.storeDir, "blobs"));
    const data = new Uint8Array([1, 2, 3]);
    const { hash } = blobs.put(data, "image/png");
    blobs.attach("original", "photo", hash);
    db.close();
    const source = { ...seed(root + "-incoming"), storeDir: join(root + "-incoming", "store") };
    rmSync(source.linksDb);
    if (failure === "migration") {
      const newer = openDatabase(join(source.storeDir, "boards.db"));
      newer.exec("PRAGMA user_version=9999");
      newer.close();
    } else writeFileSync(join(source.boardsDir, "invalid.excalidraw"), "{");
    const file = root + ".tar.gz";
    backup(file, source);
    await expect(restore(file, target)).rejects.toThrow();
    expect(summary(target)).toEqual(original);
    const back = openDatabase(join(target.storeDir, "boards.db"));
    try {
      expect(new SqliteStore(back).board("original")).not.toBeNull();
      expect([...new BlobStore(back, join(target.storeDir, "blobs")).get(hash)!]).toEqual([...data]);
    } finally {
      back.close();
    }
  });

test("a late swap collision rolls back boards and reviews without overwriting the saved store", async () => {
  const root = join(scratch, "collision");
  const target = { ...seed(root), storeDir: join(root, "store") };
  const before = summary(target);
  mkdirSync(target.storeDir);
  const now = new Date("2026-12-19T12:00:00Z");
  const saved = target.storeDir + ".pre-restore-2026-12-19T12-00-00-000Z";
  writeFileSync(saved, "keep");
  const incoming = seed(root + "-source");
  rmSync(incoming.linksDb);
  rmSync(join(incoming.boardsDir, "with-snapshot.excalidraw"));
  const file = root + ".tar.gz";
  backup(file, incoming);
  await expect(restore(file, target, now)).rejects.toThrow(/already exists/);
  expect(summary(target)).toEqual(before);
  expect(readFileSync(saved, "utf8")).toBe("keep");
});

test("online capture excludes concurrent GC and refuses missing live or snapshot bytes", async () => {
  const { openDatabase } = await import("../src/core/schema.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { guardBlobs } = await import("../src/core/blobs.ts");
  const root = join(scratch, "capture");
  const paths = { ...seed(root), storeDir: join(root, "store") };
  const db = openDatabase(join(paths.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  store.createBoard("b", { now: 1 });
  const blobs = new BlobStore(db, join(paths.storeDir, "blobs"));
  const bytes = Buffer.from("GIF89a");
  const { hash } = blobs.put(bytes, "image/gif");
  blobs.attach("b", "photo", hash);
  const archive = join(root, "test.tar.gz");
  const release = guardBlobs(join(paths.storeDir, "blobs"));
  try {
    expect(() => backup(archive, paths)).toThrow(/busy/);
    store.setRev("b", 1, 1);
    expect(() => blobs.collect(Date.now() + 172800000)).toThrow(/busy/);
    expect(blobs.file("b", "photo")?.hash).toBe(hash);
  } finally {
    release();
  }
  db.exec("INSERT INTO snapshots(board,name,rev,created_at,content) VALUES('b','past',1,1,x'00')");
  db.query("INSERT INTO snapshot_files VALUES('b','past','photo',?,1)").run(hash);
  backup(archive, paths);
  const { dir, manifest } = readBackup(archive);
  const incomplete = join(root, "incomplete.tar.gz");
  rmSync(join(dir, "store", "blobs", hash.slice(0, 2), hash));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ ...manifest, store: manifest.store?.filter((f) => !f.path.endsWith(hash)) }),
  );
  expect(Bun.spawnSync(["tar", "-czf", incomplete, "-C", dir, "."]).exitCode).toBe(0);
  rmSync(dir, { recursive: true, force: true });
  const target = { ...seed(join(scratch, "bad-capture")), storeDir: join(scratch, "bad-capture", "store") };
  const before = summary(target);
  await expect(restore(incomplete, target)).rejects.toThrow(/blob/);
  expect(summary(target)).toEqual(before);
  rmSync(blobs.path(hash));
  expect(() => backup(archive, paths)).toThrow(/blob/);
  blobs.detach("b", "photo");
  expect(() => backup(archive, paths)).toThrow(/blob/);
  writeFileSync(blobs.path(hash), "corrupt");
  expect(() => backup(archive, paths)).toThrow(/blob/);
  db.close();
});

test("overlapping restore destinations are rejected before moving original state", async () => {
  const { symlinkSync } = await import("node:fs");
  const archive = join(scratch, "overlap.tar.gz");
  backup(archive, seed(join(scratch, "overlap-source")));
  const root = join(scratch, "overlap-target");
  const paths = seed(root);
  const marker = join(paths.boardsDir, "original");
  writeFileSync(marker, "keep");
  const alias = join(root, "alias");
  symlinkSync(paths.boardsDir, alias);
  for (const target of [
    { ...paths, storeDir: root },
    { ...paths, storeDir: paths.boardsDir + "/../boards" },
    { ...paths, storeDir: join(alias, "missing", "nested") },
    { ...paths, linksDb: join(paths.boardsDir, "links.sqlite") },
    { ...paths, storeDir: paths.linksDb + "-wal" },
  ]) {
    await expect(restore(archive, target)).rejects.toThrow(/overlap/i);
    expect(readFileSync(marker, "utf8")).toBe("keep");
    expect(existsSync(paths.linksDb)).toBe(true);
  }
});

test("SIGKILL between swaps prevents a fresh engine opening mixed state", async () => {
  const { engineEnv } = await import("./support/engine-process.ts");
  const archive = join(scratch, "interrupt.tar.gz");
  backup(archive, seed(join(scratch, "interrupt-src")));
  const root = join(scratch, "interrupt-target");
  const paths = { ...seed(root), storeDir: join(root, "store") };
  const env = engineEnv(root, { AGENT_BOARDS_LINKS_DB: paths.linksDb });
  const killed = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
   import fs from "node:fs";
   import {mock} from "bun:test";
   const original={...fs};
   const paths=JSON.parse(process.argv[2]);
   mock.module("node:fs",()=>({...original,renameSync(a,b){
     original.renameSync(a,b);
     if(a===paths.boardsDir) process.kill(process.pid,"SIGKILL");
   }}));
   const {restore}=await import("./src/backup.ts");
   await restore(process.argv[1],paths);
 `,
      archive,
      JSON.stringify(paths),
    ],
    { env },
  );
  expect(killed.signalCode, killed.stderr.toString()).toBe("SIGKILL");
  expect(existsSync(paths.boardsDir)).toBe(false);
  const restart = Bun.spawnSync([process.execPath, "src/sidecar/main.ts"], { env, timeout: 3000 });
  expect(restart.stderr.toString() + restart.stdout.toString()).toMatch(/Interrupted restore.*pre-restore/i);
  expect(existsSync(join(paths.storeDir, "boards.db"))).toBe(false);
  expect(() => acquireLock(lockPath(paths.storeDir), 0)).toThrow(/Interrupted restore/);
  const journal = restoreJournalSchema.parse(JSON.parse(readFileSync(restoreJournal(paths.storeDir), "utf8")));
  expect(journal.archive).toBe(archive);
  expect(journal.moves.some((m) => m.path === paths.boardsDir && m.existed)).toBe(true);
  // A corrupt journal must still block startup instead of allowing mixed state to open.
  writeFileSync(restoreJournal(paths.storeDir), "{corrupt");
  expect(() => acquireLock(lockPath(paths.storeDir), 0)).toThrow(/Interrupted restore/);
}, 10000);

test("backup manifest, journal and lock schemas enforce structure while preserving existing semantics", () => {
  const hash = "a".repeat(64);
  const v1Manifest: Manifest = {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: "2026-12-20T00:00:00.000Z",
    engine: { version: "0.1.0", git: "abc" },
    boards: [{ path: "board.excalidraw", bytes: 12, sha256: hash }],
    linksDb: null,
  };
  expect(parseBackupManifest(v1Manifest, "v1.tar.gz")).toEqual(v1Manifest);
  expect(() => parseBackupManifest({ ...v1Manifest, format: "other" }, "bad.tar.gz")).toThrow(
    /not an Agent Boards backup/,
  );
  expect(() => parseBackupManifest({ ...v1Manifest, version: 99 }, "future.tar.gz")).toThrow(
    /backup version 99; this engine reads up to 2/,
  );
  for (const badPath of ["../escape", "a/../../b", "a\\..\\b", "/etc/passwd", "./foo", "a\0b"]) {
    expect(() =>
      parseBackupManifest({ ...v1Manifest, boards: [{ path: badPath, bytes: 1, sha256: hash }] }, "bad.tar.gz"),
    ).toThrow(/Unsafe path in backup/);
  }
  expect(() =>
    parseBackupManifest({ ...v1Manifest, boards: [{ path: "a", bytes: 1, sha256: "not-hex" }] }, "bad.tar.gz"),
  ).toThrow(/sha256/);
  expect(() =>
    parseBackupManifest({ ...v1Manifest, boards: [{ path: "a", bytes: -1, sha256: hash }] }, "bad.tar.gz"),
  ).toThrow();
  expect(() => parseBackupManifest({ ...v1Manifest, version: 0 }, "bad.tar.gz")).toThrow();
  expect(() => parseBackupManifest(null, "bad.tar.gz")).toThrow();

  expect(restoreJournalSchema.safeParse({ archive: "", moves: [] }).success).toBe(false);
  expect(restoreJournalSchema.safeParse({ archive: "/a.tar.gz", moves: [{ path: "/a", saved: "/b" }] }).success).toBe(
    false,
  );

  expect(lockOwnerSchema.safeParse({ pid: process.pid }).success).toBe(true);
  expect(lockOwnerSchema.safeParse({ pid: process.pid, port: 1, startedAt: "" }).success).toBe(true);
  expect(lockOwnerSchema.safeParse({ pid: 0 }).success).toBe(false);
  expect(lockOwnerSchema.safeParse({ pid: -5 }).success).toBe(false);
  expect(lockOwnerSchema.safeParse({ pid: 1.5 }).success).toBe(false);
  expect(lockOwnerSchema.parse({ pid: process.pid, port: "bad" }).port).toBeUndefined();

  const lockFile = lockPath(join(scratch, "schema-lock"));
  mkdirSync(join(scratch, "schema-lock"), { recursive: true });
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));
  expect(liveLockOwner(lockFile)).toEqual({ pid: process.pid });
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, port: "bad" }));
  expect(liveLockOwner(lockFile)).toEqual({ pid: process.pid });
  const stale = { pid: process.pid, startedAt: "2020-01-01T00:00:00.000Z", git: "abc" };
  writeFileSync(lockFile, JSON.stringify({ ...stale, port: "bad" }));
  expect(readLock(lockFile)).toMatchObject({ owner: stale, live: false });
  writeFileSync(lockFile, "{bad");
  expect(readLock(lockFile)).toBeNull();
});

test("verify restored file-only and store-only boards against canonical counts and blobs", async () => {
  const { verifyRestore } = await import("../scripts/verify-restore.ts");
  const src = { ...seed(join(scratch, "verify-src")), storeDir: join(scratch, "no-store") };
  new BoardSaver(src.boardsDir, quiet).write(
    "labelled",
    [{ id: "box", type: "rectangle", x: 0, y: 0, label: { text: "Generated" } }],
    [],
  );
  const work = join(scratch, "verify-files");
  const first = await verifyRestore(src, work);
  expect(first.boards.find((b) => b.id === "labelled")?.elements).toBe(2);
  expect(first.hashes.length).toBeGreaterThan(0);
  expect(first.boards.some((b) => b.snapshots > 0)).toBe(true);
  expect(first.boards.some((b) => b.blocks > 0)).toBe(true);
  const second = await verifyRestore(
    { ...src, boardsDir: join(scratch, "no-files"), storeDir: join(work, "fresh/store") },
    join(scratch, "verify-db"),
  );
  expect(second).toEqual(first);
});
