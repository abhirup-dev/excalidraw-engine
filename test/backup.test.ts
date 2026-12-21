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
import { openDatabase } from "../src/core/schema.ts";
import { acquireLock, liveLockOwner, lockPath, readLock, restoreJournal } from "../src/sidecar/lock.ts";
import { BoardSaver } from "../src/sidecar/save.ts";
import { FIXTURE_BOARD, REVIEW_PATH, SCENE_PATH } from "./fixtures/base.ts";
import { openStore } from "./support/legacy-reviews.ts";

const scratch = mkdtempSync(join(tmpdir(), "agent-boards-backup-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const quiet = () => {};

function seed(root: string) {
  const paths = {
    boardsDir: join(root, "boards"),
    linksDb: join(root, "mobile", "links.sqlite"),
    storeDir: join(root, "store"),
  };
  openDatabase(join(paths.storeDir, "boards.db")).close();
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

  const target = {
    boardsDir: join(scratch, "target", "boards"),
    linksDb: join(scratch, "target", "links.sqlite"),
    storeDir: join(scratch, "target", "store"),
  };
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
  const target = seed(join(scratch, "target2"));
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
  const target = {
    boardsDir: join(scratch, "target3", "boards"),
    linksDb: join(scratch, "target3", "l.sqlite"),
    storeDir: join(scratch, "target3", "store"),
  };
  await expect(restore(bad, target)).rejects.toThrow(/hash mismatch/);
  expect(existsSync(target.boardsDir)).toBe(false);
});

test("the store (boards.db and image blobs) is backed up consistently and restored, previous store kept", async () => {
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { applyTx } = await import("../src/core/tx.ts");
  const { complete } = await import("../src/core/ingest.ts");
  const root = join(scratch, "store-src");
  const paths = seed(root);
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

  const target = seed(join(scratch, "store-dst"));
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

// eng-2xt.3.21: a restore starts a new history for the recovered store.
test("after a restore every board has a new epoch and no tx rows, and a resuming v2 client gets a full snapshot", async () => {
  const { SqliteStore } = await import("../src/core/store.ts");
  const { applyTx } = await import("../src/core/tx.ts");
  const { complete } = await import("../src/core/ingest.ts");
  const { Registry } = await import("../src/sidecar/boards.ts");
  const root = join(scratch, "epoch-src");
  const paths = seed(root);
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

  const target = seed(join(scratch, "epoch-dst"));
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

test("unsupported backups leave the destination and archive untouched", async () => {
  const source = seed(join(scratch, "unsupported-src"));
  const file = join(scratch, "supported.tar.gz");
  backup(file, source);
  const { dir, manifest } = readBackup(file);
  try {
    const target = seed(join(scratch, "unsupported-dst"));
    const paths = [
      join(target.storeDir, "boards.db"),
      target.linksDb,
      join(target.boardsDir, FIXTURE_BOARD + ".excalidraw"),
    ];
    const original = paths.map((path) => readFileSync(path));
    for (const [version, store, error] of [
      [1, undefined, /backup version 1/],
      [2, undefined, /missing SQLite store/],
      [2, null, /missing SQLite store/],
      [2, [], /Missing backup database/],
    ] as const) {
      const archive = join(scratch, "unsupported.tar.gz");
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, version, store }));
      expect(Bun.spawnSync(["tar", "-czf", archive, "-C", dir, "."]).exitCode).toBe(0);
      const archiveBytes = readFileSync(archive);
      await expect(restore(archive, target)).rejects.toThrow(error);
      expect(paths.map((path) => readFileSync(path))).toEqual(original);
      expect(readFileSync(archive)).toEqual(archiveBytes);
      expect(existsSync(restoreJournal(target.storeDir))).toBe(false);
      expect(existsSync(target.storeDir + ".ownership.sqlite")).toBe(false);
    }
    rmSync(join(source.storeDir, "boards.db"));
    const missing = join(scratch, "missing-store.tar.gz");
    expect(() => backup(missing, source)).toThrow(/No board store/);
    expect(existsSync(missing)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("a failed store upgrade preserves the complete live store and archived state", async () => {
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const root = join(scratch, "fail-store-upgrade");
  const target = seed(root);
  const original = summary(target);
  const db = openDatabase(join(target.storeDir, "boards.db"));
  new SqliteStore(db).createBoard("original", { now: 1 });
  const blobs = new BlobStore(db, join(target.storeDir, "blobs"));
  const data = new Uint8Array([1, 2, 3]);
  const { hash } = blobs.put(data, "image/png");
  blobs.attach("original", "photo", hash);
  db.close();
  const source = seed(root + "-incoming");
  rmSync(source.linksDb);
  const newer = openDatabase(join(source.storeDir, "boards.db"));
  newer.exec("PRAGMA user_version=9999");
  newer.close();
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
  const target = seed(root);
  const before = summary(target);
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
  acquireLock(lockPath(target.storeDir), 0)();
});

test("online capture excludes concurrent GC and refuses missing live or snapshot bytes", async () => {
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { guardBlobs } = await import("../src/core/blobs.ts");
  const root = join(scratch, "capture");
  const paths = seed(root);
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
  const target = seed(join(scratch, "bad-capture"));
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
  const paths = seed(root);
  const env = engineEnv(root, { AGENT_BOARDS_LINKS_DB: paths.linksDb });
  const originalStore = new Uint8Array(readFileSync(join(paths.storeDir, "boards.db")));
  const killed = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
   import fs from "node:fs";
   import {mock} from "bun:test";
   const {acquireLock,lockPath}=await import("./src/sidecar/lock.ts");
   const assert=(await import("node:assert/strict")).default;
   const original={...fs};
   const paths=JSON.parse(process.argv[2]);
   mock.module("node:fs",()=>({...original,renameSync(a,b){
     if(a===paths.boardsDir) {
       assert.throws(()=>acquireLock(lockPath(paths.storeDir),0), /busy/);
       original.renameSync(a,b);
       process.kill(process.pid,"SIGKILL");
     }
     original.renameSync(a,b);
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
  expect(new Uint8Array(readFileSync(join(paths.storeDir, "boards.db")))).toEqual(originalStore);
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
  const validManifest: Manifest = {
    format: BACKUP_FORMAT,
    version: 2,
    createdAt: "2026-12-20T00:00:00.000Z",
    engine: { version: "0.2.0", git: "abc" },
    boards: [{ path: "board.excalidraw", bytes: 12, sha256: hash }],
    linksDb: null,
    store: [{ path: "boards.db", bytes: 12, sha256: hash }],
  };
  expect(parseBackupManifest(validManifest, "v2.tar.gz")).toEqual(validManifest);
  expect(() => parseBackupManifest({ ...validManifest, format: "other" }, "bad.tar.gz")).toThrow(
    /not an Agent Boards backup/,
  );
  expect(() => parseBackupManifest({ ...validManifest, version: 99 }, "future.tar.gz")).toThrow(
    /backup version 99; this engine requires version 2/,
  );
  for (const badPath of ["../escape", "a/../../b", "a\\..\\b", "/etc/passwd", "./foo", "a\0b"]) {
    expect(() =>
      parseBackupManifest({ ...validManifest, boards: [{ path: badPath, bytes: 1, sha256: hash }] }, "bad.tar.gz"),
    ).toThrow(/Unsafe path in backup/);
  }
  expect(() =>
    parseBackupManifest({ ...validManifest, boards: [{ path: "a", bytes: 1, sha256: "not-hex" }] }, "bad.tar.gz"),
  ).toThrow(/sha256/);
  expect(() =>
    parseBackupManifest({ ...validManifest, boards: [{ path: "a", bytes: -1, sha256: hash }] }, "bad.tar.gz"),
  ).toThrow();
  expect(() => parseBackupManifest({ ...validManifest, version: 0 }, "bad.tar.gz")).toThrow();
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

test("verify a restored V2 board against canonical counts and blobs", async () => {
  const { verifyRestore } = await import("../scripts/verify-restore.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { complete } = await import("../src/core/ingest.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { applyTx } = await import("../src/core/tx.ts");
  const src = seed(join(scratch, "verify-src"));
  const db = openDatabase(join(src.storeDir, "boards.db"));
  const store = new SqliteStore(db);
  const blobs = new BlobStore(db, join(src.storeDir, "blobs"));
  try {
    const element = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
    expect(applyTx(store, "b", { id: "t1", ops: [{ op: "create", element }] }, { create: true }).ok).toBe(true);
    const { hash } = blobs.put(new Uint8Array([1, 2, 3]), "image/png");
    blobs.attach("b", "photo", hash);
    expect(applyTx(store, "b", { id: "t2", ops: [{ op: "snapshot.save", name: "past" }] }).ok).toBe(true);
  } finally {
    db.close();
  }
  const got = await verifyRestore(src, join(scratch, "verify-db"));
  expect(got.boards).toEqual([{ id: "b", elements: 1, blocks: 0, snapshots: 1 }]);
  expect(got.hashes).toHaveLength(1);
});
