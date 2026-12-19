// Backup and restore of one host's board state: every file in the boards dir (scenes with their snapshots, blocks
// and inline images) plus the links/comments database, as one .tar.gz with a manifest of sizes and hashes.
// Restore verifies the archive, refuses while an engine holds the state, and moves the current state aside
// (<dir>.pre-restore-<time>) instead of deleting it.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { lockPath } from "./sidecar/lock.ts";
import { BUILD } from "./version.ts";

export const BACKUP_FORMAT = "agent-boards-backup";
export const BACKUP_VERSION = 1;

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
}

type Paths = Pick<Config, "boardsDir" | "linksDb">;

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
    if (!d.isFile() || d.name === ".engine.lock" || d.name.endsWith(".tmp")) return [];
    return [rel];
  });
}

function tar(args: string[]) {
  const r = Bun.spawnSync(["tar", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`tar ${args[0]} failed: ${r.stderr.toString().trim()}`);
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
      // A consistent copy even while the gateway writes.
      const db = new Database(paths.linksDb, { readonly: true });
      try {
        db.exec(`VACUUM INTO '${join(stage, "links.sqlite").replace(/'/g, "''")}'`);
      } finally {
        db.close();
      }
      linksDb = entry(stage, "links.sqlite");
    }
    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      engine: { version: BUILD.version, git: BUILD.git },
      boards: boards.map((rel) => entry(join(stage, "boards"), rel)),
      linksDb,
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
    return { dir, manifest };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function engineHolds(boardsDir: string): number | null {
  try {
    const { pid } = JSON.parse(readFileSync(lockPath(boardsDir), "utf8")) as { pid: number };
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export interface RestoreResult {
  readonly manifest: Manifest;
  /** Where the previous state was moved, if there was any. */
  readonly previous: { readonly boardsDir?: string; readonly linksDb?: string };
}

/** Replaces the state at `paths` with the archive's. The engine must be stopped. */
export function restore(file: string, paths: Paths, now = new Date()): RestoreResult {
  const pid = engineHolds(paths.boardsDir);
  if (pid)
    throw new Error(`The board engine (pid ${pid}) is using ${paths.boardsDir}. Stop it first: excalidraw daemon stop`);
  const { dir, manifest } = readBackup(file);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const previous: { boardsDir?: string; linksDb?: string } = {};
  try {
    if (existsSync(paths.boardsDir)) {
      previous.boardsDir = `${paths.boardsDir}.pre-restore-${stamp}`;
      renameSync(paths.boardsDir, previous.boardsDir);
    }
    mkdirSync(dirname(paths.boardsDir), { recursive: true });
    cpSync(join(dir, "boards"), paths.boardsDir, { recursive: true });
    if (manifest.linksDb) {
      if (existsSync(paths.linksDb)) {
        previous.linksDb = `${paths.linksDb}.pre-restore-${stamp}`;
        renameSync(paths.linksDb, previous.linksDb);
      }
      mkdirSync(dirname(paths.linksDb), { recursive: true, mode: 0o700 });
      cpSync(join(dir, "links.sqlite"), paths.linksDb);
    }
    return { manifest, previous };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
