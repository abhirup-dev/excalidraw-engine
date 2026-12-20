// Single-instance lock: one engine per store dir (the store is what two engines must never share). The lock file
// holds the owner's pid, start time, version and port; a second start reads it and refuses. A lock whose pid is dead,
// or alive but started at another time (the pid was reused, e.g. after a reboot), is stale and taken over. The engine
// takes it; import, restore and doctor read it.
import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type LockOwner, lockOwnerSchema } from "../backup-schema.ts";
import { BUILD } from "../version.ts";

export type { LockOwner } from "../backup-schema.ts";

export class LockHeld extends Error {
  override readonly name = "LockHeld";
  constructor(
    readonly path: string,
    readonly owner: LockOwner,
  ) {
    super(
      `Board engine already running: pid ${owner.pid}, version ${owner.version ?? "unknown"} (${owner.git ?? "unknown"}), port ${owner.port ?? "unknown"} (lock ${path})`,
    );
  }
}

export const restoreJournal = (store: string) => resolve(store) + ".restore-pending.json";
export const lockPath = (storeDir: string): string => join(storeDir, ".engine.lock");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When process `pid` started (ms), from ps; null when it cannot be told. */
function processStart(pid: number): number | null {
  try {
    const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const t = Date.parse(r.stdout.toString().trim());
    return r.exitCode === 0 && Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** How far the lock's start time may be from the process's (module load lags exec; ps has 1 s resolution). */
const START_SLACK_MS = 30_000;

/** The lock's owner is the process running now: its pid is alive and, when both are known, started when it says. */
function holds(owner: LockOwner): boolean {
  if (!alive(owner.pid)) return false;
  const claimed = owner.startedAt ? Date.parse(owner.startedAt) : NaN;
  const actual = Number.isFinite(claimed) ? processStart(owner.pid) : null;
  return actual === null || Math.abs(actual - claimed) <= START_SLACK_MS;
}

const lockPidSchema = lockOwnerSchema.unwrap().pick({ pid: true });

function readOwner(path: string): LockOwner | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const parsed = lockOwnerSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // Corrupt display metadata must never make a running owner look dead.
    const pid = lockPidSchema.safeParse(raw);
    return pid.success ? pid.data : null;
  } catch {
    return null;
  }
}

/** The lock at `path` and whether its owner still holds it; null when there is none (or it is unreadable). */
export function readLock(path: string): { owner: LockOwner; live: boolean } | null {
  const owner = readOwner(path);
  return owner ? { owner, live: holds(owner) } : null;
}

/** The owner of the lock at `path` when it is held by a live process, else null (no lock, stale or unreadable). */
export function liveLockOwner(path: string): LockOwner | null {
  const lock = readLock(path);
  return lock?.live ? lock.owner : null;
}

/** Records in our own lock the port the engine bound (it may have asked for 0); someone else's lock is left alone. */
export function setLockPort(path: string, port: number): void {
  const owner = readOwner(path);
  if (owner?.pid !== process.pid || owner.port === port) return;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...owner, port }), { mode: 0o600 });
  renameSync(tmp, path); // atomic: readers see the old lock or the new one
}

/**
 * The SQLite writer lock serializes stale-owner checks, publication and release.
 * Keep this inode beside the store across directory swaps. Never unlink it.
 * The OS releases the writer lock even on SIGKILL. The JSON file remains
 * readable for diagnostics and compatibility with older daemons.
 */
export function guardStore(path: string) {
  const store = resolve(dirname(path));
  mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
  const guard = new Database(store + ".ownership.sqlite");
  try {
    guard.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    const journal = restoreJournal(store);
    if (existsSync(journal))
      throw Error(
        "Interrupted restore. Keep the engine stopped. Inspect " +
          journal +
          " and recover the pre-restore paths per docs/IMPORT.md before removing the journal.",
      );
  } catch (error) {
    guard.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      const owner = readOwner(path);
      if (owner) throw new LockHeld(path, owner);
      throw new Error(`Store is busy with startup or maintenance: ${store}`);
    }
    throw error;
  }
  let active = true;
  return Object.assign(
    () => {
      if (active) guard.close();
      active = false;
    },
    { owns: (dir: string) => active && resolve(dir) === store },
  );
}

export function acquireLock(path: string, port: number): () => void {
  const unlock = guardStore(path);
  try {
    const release = publishOwner(path, port);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        release();
      } finally {
        unlock();
      }
    };
  } catch (error) {
    unlock();
    throw error;
  }
}

function publishOwner(path: string, port: number): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me: LockOwner = { pid: process.pid, port, version: BUILD.version, git: BUILD.git, startedAt: BUILD.startedAt };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Write a private temp file, then hard-link it into place: link() fails with EEXIST if the lock exists, and
      // readers never see a half-written lock.
      const tmp = `${path}.${process.pid}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, JSON.stringify(me));
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(tmp, path);
      } finally {
        unlinkSync(tmp);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (readOwner(path)?.pid === process.pid) unlinkSync(path);
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const owner = readOwner(path);
    if (owner && owner.pid !== process.pid && holds(owner)) throw new LockHeld(path, owner);
    // Stale (dead or reused pid) or unreadable: take it over.
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  throw new Error(`Could not take the engine lock ${path}`);
}
