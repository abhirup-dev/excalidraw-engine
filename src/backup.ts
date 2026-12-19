// Backup and restore of one host's board state: the canonical store (boards.db and its image blobs, where boards
// persist), every file in the legacy boards dir (scenes with their snapshots, blocks and inline images) and the
// links/comments database, as one .tar.gz with a manifest of sizes and hashes.
// Restore verifies the archive, refuses while an engine holds the state, and moves the current state aside
// (<dir>.pre-restore-<time>) instead of deleting it. A restored store starts a new history on every board (a fresh
// epoch, no tx rows: clients resync from a full snapshot). A backup without a store (version 1) restored over a store
// moves that store aside too and imports the restored boards dir into a fresh one, since the store would otherwise
// win over the restored files.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Config } from "./config.ts";
import { guardBlobs } from "./core/blobs.ts";
import { openDatabase } from "./core/schema.ts";
import { SqliteStore } from "./core/store.ts";
import type { ImportReport } from "./legacy-import.ts";
import { guardStore, liveLockOwner, lockPath, restoreJournal } from "./sidecar/lock.ts";
import { BUILD } from "./version.ts";

export const BACKUP_FORMAT = "agent-boards-backup";
/** 2 adds the store (`store/boards.db`, `store/blobs/...`); version 1 archives still restore. */
export const BACKUP_VERSION = 2;

export interface ManifestFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}
export interface Manifest {
  readonly format: typeof BACKUP_FORMAT;
  readonly version: number;
  readonly createdAt: string;
  readonly engine: { readonly version: string; readonly git: string };
  readonly boards: readonly ManifestFile[];
  readonly linksDb: ManifestFile | null;
  /** The store's files, relative to `store/` in the archive (absent before version 2, null when there was none). */
  readonly store?: readonly ManifestFile[] | null;
}

type Paths = Pick<Config, "boardsDir" | "linksDb"> & Partial<Pick<Config, "storeDir">>;

/** A consistent copy of a SQLite database, even while another process writes it. */
function copyDatabase(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  const db = new Database(from, { readonly: true });
  try {
    db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const entry = (root: string, path: string): ManifestFile => ({
  path,
  bytes: statSync(join(root, path)).size,
  sha256: sha256(join(root, path)),
});

/** Files under `dir`, relative, skipping the engine lock and temp files. */
function listFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const rel = prefix ? `${prefix}/${d.name}` : d.name;
    if (d.isDirectory()) return listFiles(join(dir, d.name), rel);
    if (!d.isFile() || d.name.startsWith(".tmp-") || d.name === ".engine.lock" || d.name.endsWith(".tmp")) return [];
    return [rel];
  });
}

function tar(args: string[]) {
  const r = Bun.spawnSync(["tar", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`tar ${args[0]} failed: ${r.stderr.toString().trim()}`);
}

/** The manifest alone cannot detect a file omitted before it was written. */
function verifyBlobs(root: string) {
  const db = new Database(join(root, "boards.db"), { readonly: true });
  try {
    const pinned = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_files'").get();
    const sql = "SELECT DISTINCT hash FROM files" + (pinned ? " UNION SELECT hash FROM snapshot_files" : "");
    for (const { hash } of db.query(sql).all() as { hash: string }[]) {
      if (!/^[0-9a-f]{64}$/.test(hash)) throw Error("Invalid blob hash");
      const path = join(root, "blobs", hash.slice(0, 2), hash);
      if (!existsSync(path) || sha256(path) !== hash) throw Error("Missing or corrupt image blob " + hash);
    }
  } finally {
    db.close();
  }
}

/** Writes a backup archive to `file`. Safe while the engine runs (board files are replaced atomically). */
export function backup(file: string, paths: Paths): Manifest {
  const stage = mkdtempSync(join(tmpdir(), "agent-boards-backup-"));
  try {
    const boards = listFiles(paths.boardsDir);
    for (const rel of boards) {
      mkdirSync(dirname(join(stage, "boards", rel)), { recursive: true });
      cpSync(join(paths.boardsDir, rel), join(stage, "boards", rel));
    }
    let linksDb: ManifestFile | null = null;
    if (existsSync(paths.linksDb)) {
      // Preserve unmigrated discussions in the legacy archive slot without copying grants.
      const old = new Database(paths.linksDb, { readonly: true });
      const reviews = new Database(join(stage, "links.sqlite"));
      try {
        reviews.exec("CREATE TABLE reviews(board TEXT PRIMARY KEY,version INTEGER,value TEXT)");
        if (old.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviews'").get()) {
          const insert = reviews.query("INSERT INTO reviews VALUES(?,?,?)");
          reviews.transaction(() => {
            for (const row of old.query("SELECT board,version,value FROM reviews").all() as {
              board: string;
              version: number;
              value: string;
            }[])
              insert.run(row.board, row.version, row.value);
          })();
        }
      } finally {
        old.close();
        reviews.close();
      }
      linksDb = entry(stage, "links.sqlite");
    }
    let store: ManifestFile[] | null = null;
    const storeDb = paths.storeDir && join(paths.storeDir, "boards.db");
    if (paths.storeDir && storeDb && existsSync(storeDb)) {
      // Exclude physical deletion until the snapshot and its immutable files are staged.
      const release = guardBlobs(join(paths.storeDir, "blobs"));
      try {
        // The database first: blobs are written before the rows that reference them, so every referenced blob is
        // already on disk when they are copied next (blob files are immutable, named by their hash).
        copyDatabase(storeDb, join(stage, "store", "boards.db"));
        const blobs = listFiles(join(paths.storeDir, "blobs"), "blobs");
        for (const rel of blobs) {
          mkdirSync(dirname(join(stage, "store", rel)), { recursive: true });
          cpSync(join(paths.storeDir, rel), join(stage, "store", rel));
        }
        verifyBlobs(join(stage, "store"));
        store = ["boards.db", ...blobs].map((rel) => entry(join(stage, "store"), rel));
      } finally {
        release();
      }
    }
    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      engine: { version: BUILD.version, git: BUILD.git },
      boards: boards.map((rel) => entry(join(stage, "boards"), rel)),
      linksDb,
      store,
    };
    writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    mkdirSync(dirname(resolve(file)), { recursive: true });
    tar(["-czf", resolve(file), "-C", stage, "."]);
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Extracts and verifies an archive into a new temp dir. The caller removes it. */
export function readBackup(file: string): { dir: string; manifest: Manifest } {
  const dir = mkdtempSync(join(tmpdir(), "agent-boards-restore-"));
  try {
    tar(["-xzf", resolve(file), "-C", dir]);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
    if (manifest.format !== BACKUP_FORMAT) throw new Error(`${file} is not an Agent Boards backup`);
    if (manifest.version > BACKUP_VERSION)
      throw new Error(`${file} is backup version ${manifest.version}; this engine reads up to ${BACKUP_VERSION}`);
    const check = (root: string, f: ManifestFile) => {
      if (f.path.split("/").includes("..")) throw new Error(`Unsafe path in backup: ${f.path}`);
      if (sha256(join(root, f.path)) !== f.sha256) throw new Error(`Backup is corrupt: ${f.path} hash mismatch`);
    };
    for (const f of manifest.boards) check(join(dir, "boards"), f);
    if (manifest.linksDb) check(dir, manifest.linksDb);
    for (const f of manifest.store ?? []) check(join(dir, "store"), f);
    return { dir, manifest };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export interface RestoreResult {
  readonly manifest: Manifest;
  /** Where the previous state was moved, if there was any. */
  readonly previous: { readonly boardsDir?: string; readonly linksDb?: string; readonly storeDir?: string };
  /** Boards given a new epoch in the restored store. */
  readonly rotated: readonly string[];
  /** A backup without a store restored over one: the import of the restored boards dir into a fresh store. */
  readonly imported?: ImportReport;
}

/** Every board in the store at `storeDir` starts a new history (see Store.rotateEpoch). */
function rotateEpochs(storeDir: string): string[] {
  const db = openDatabase(join(storeDir, "boards.db"));
  try {
    const store = new SqliteStore(db);
    const ids = store.boardList().map((b) => b.id);
    for (const id of ids) store.rotateEpoch(id);
    return ids;
  } finally {
    db.close();
  }
}

// Resolve aliases even when the destination itself has not yet been created.
function physicalPath(path: string): string {
  const suffix: string[] = [];
  let parent = resolve(path);
  while (!existsSync(parent)) {
    if (dirname(parent) === parent) throw Error("Cannot resolve restore destination " + path);
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  return join(realpathSync(parent), ...suffix);
}

function checkDestinations(paths: Paths) {
  const targets = [
    paths.boardsDir,
    ...(paths.storeDir
      ? [paths.storeDir, restoreJournal(paths.storeDir), resolve(paths.storeDir) + ".ownership.sqlite"]
      : []),
    ...["", "-wal", "-shm", "-journal"].map((suffix) => paths.linksDb + suffix),
  ];
  for (const normalize of [(path: string) => resolve(path), physicalPath]) {
    const destinations = targets.map(normalize);
    for (const [i, a] of destinations.entries())
      for (const b of destinations.slice(i + 1)) {
        if (a === b || a === sep || b === sep || a.startsWith(b + sep) || b.startsWith(a + sep))
          throw Error("Restore destinations overlap: " + a + " and " + b);
      }
  }
}

/** Replaces the state at `paths` with the archive's. The engine must be stopped. */
export async function restore(file: string, paths: Paths, now = new Date()): Promise<RestoreResult> {
  checkDestinations(paths);
  const release = paths.storeDir ? guardStore(lockPath(paths.storeDir)) : undefined;
  try {
    return await restoreOwned(file, paths, now);
  } finally {
    release?.();
  }
}

async function restoreOwned(file: string, paths: Paths, now: Date): Promise<RestoreResult> {
  const owner = paths.storeDir ? liveLockOwner(lockPath(paths.storeDir)) : null;
  if (owner)
    throw new Error(
      `The board engine (pid ${owner.pid}) is using ${paths.storeDir}. Stop it first: excalidraw daemon stop`,
    );
  const { dir, manifest } = readBackup(file);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const previous: { boardsDir?: string; linksDb?: string; storeDir?: string } = {};
  const undo: Array<() => void> = [];
  const journal = paths.storeDir ? restoreJournal(paths.storeDir) : undefined;
  const moves: { path: string; saved: string; existed: boolean }[] = [];
  let published = false;
  function clearJournal() {
    if (journal && published) rmSync(journal, { force: true });
  }
  try {
    // Prepare the complete replacement in the extracted archive. The live
    // store stays guarded and untouched through migration and async import.
    const boards = join(dir, "boards"),
      store = join(dir, "store");
    if (!manifest.boards.length) mkdirSync(boards, { recursive: true });
    const replaceStore = paths.storeDir && (manifest.store || existsSync(paths.storeDir));
    let rotated: string[] = [];
    let imported: ImportReport | undefined;
    if (replaceStore) {
      if (manifest.store) {
        if (!existsSync(join(store, "boards.db"))) throw Error("Missing backup database");
        rotated = rotateEpochs(store);
        verifyBlobs(store);
      } else {
        const { runImport } = await import("./legacy-import.ts");
        const args = { from: boards, store, replace: false, dryRun: false, json: false };
        imported = await runImport(args, { storeDir: store, boardsDir: boards });
        if (!imported.ok) throw Error("Importing restored boards failed. Original state retained.");
      }
    }
    function swap(path: string, source?: string, saved = path + ".pre-restore-" + stamp) {
      const existed = existsSync(path);
      if (existsSync(saved)) throw Error("Previous restore already exists: " + saved);
      if (journal) {
        // Publish each intention before touching either path. A killed process
        // leaves the last complete journal outside every swapped directory.
        moves.push({ path: resolve(path), saved: resolve(saved), existed });
        const tmp = journal + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify({ archive: resolve(file), moves }, null, 2), { mode: 0o600, flag: "wx" });
        renameSync(tmp, journal);
        published = true;
      }
      if (existed) {
        renameSync(path, saved);
        undo.push(() => renameSync(saved, path));
      }
      if (source) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        undo.push(() => rmSync(path, { recursive: true, force: true }));
        cpSync(source, path, { recursive: true });
      }
      return existed ? saved : undefined;
    }
    const priorBoards = swap(paths.boardsDir, boards);
    if (priorBoards) previous.boardsDir = priorBoards;
    // An absent review source must also replace the destination's WAL family.
    const priorLinks = swap(paths.linksDb, manifest.linksDb ? join(dir, "links.sqlite") : undefined);
    if (priorLinks) previous.linksDb = priorLinks;
    for (const suffix of ["-wal", "-shm", "-journal"])
      swap(paths.linksDb + suffix, undefined, paths.linksDb + ".pre-restore-" + stamp + suffix);
    if (paths.storeDir && replaceStore) {
      const priorStore = swap(paths.storeDir, store);
      if (priorStore) previous.storeDir = priorStore;
    }
    clearJournal();
    return { manifest, previous, rotated, ...(imported ? { imported } : {}) };
  } catch (error) {
    const failures: unknown[] = [];
    for (const revert of undo.reverse())
      try {
        revert();
      } catch (e) {
        failures.push(e);
      }
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Restore failed and rollback was incomplete. Check pre-restore paths.",
      );
    clearJournal();
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
