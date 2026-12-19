// Single-instance lock: one engine per store dir (the store is what two engines must never share). The lock file
// holds the owner's pid, start time, version and port; a second start reads it and refuses. A lock whose pid is dead,
// or alive but started at another time (the pid was reused, e.g. after a reboot), is stale and taken over. The engine
// takes it; import, restore and doctor read it.
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BUILD } from "../version.ts";

export interface LockOwner {
  readonly pid: number;
  readonly port: number;
  readonly version: string;
  readonly git: string;
  readonly startedAt: string;
}

export class LockHeld extends Error {
  override readonly name = "LockHeld";
  constructor(
    readonly path: string,
    readonly owner: LockOwner,
  ) {
    super(
      `Board engine already running: pid ${owner.pid}, version ${owner.version} (${owner.git}), port ${owner.port} (lock ${path})`,
    );
  }
}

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
  const claimed = Date.parse(owner.startedAt);
  const actual = Number.isFinite(claimed) ? processStart(owner.pid) : null;
  return actual === null || Math.abs(actual - claimed) <= START_SLACK_MS;
}

function readOwner(path: string): LockOwner | null {
  try {
    const owner = JSON.parse(readFileSync(path, "utf8")) as LockOwner;
    return Number.isInteger(owner.pid) ? owner : null;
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

/** Takes the lock or throws LockHeld. Returns a release function (idempotent, only removes our own lock). */
export function acquireLock(path: string, port: number): () => void {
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
