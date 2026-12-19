// Single-instance lock: one engine per state dir. The lock file holds the owner's pid, version and port; a second
// start reads it and refuses, a lock left by a dead process is taken over.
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

export const lockPath = (boardsDir: string): string => join(boardsDir, ".engine.lock");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(path: string): LockOwner | null {
  try {
    const owner = JSON.parse(readFileSync(path, "utf8")) as LockOwner;
    return Number.isInteger(owner.pid) ? owner : null;
  } catch {
    return null;
  }
}

/** The owner of the lock at `path` when it is held by a live process, else null (no lock, stale or unreadable). */
export function liveLockOwner(path: string): LockOwner | null {
  const owner = readOwner(path);
  return owner && alive(owner.pid) ? owner : null;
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
    if (owner && owner.pid !== process.pid && alive(owner.pid)) throw new LockHeld(path, owner);
    // Stale (dead pid) or unreadable: take it over.
    try {
      unlinkSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  throw new Error(`Could not take the engine lock ${path}`);
}
