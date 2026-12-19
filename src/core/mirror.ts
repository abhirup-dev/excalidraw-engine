// The optional export mirror (docs/PLATFORM-PROPOSAL.md section 2.4): after commits, each changed board is written
// one way to <dir>/<board>.excalidraw for QuickLook, git or ExcalidrawZ's file list. It never reads the folder.
// Writes are debounced per board and atomic (export.ts writeExport); failures are logged, never thrown at the
// committer.
import { join } from "node:path";
import { logger } from "../log/log.mjs";
import { isBoardId } from "../protocol/index.ts";
import type { BlobStore } from "./blobs.ts";
import { exportBoard, writeExport } from "./export.ts";
import type { Store } from "./store.ts";

export interface MirrorTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface MirrorOptions {
  readonly store: Store;
  readonly blobs: BlobStore;
  /** The folder the .excalidraw files go to (created on first write). */
  readonly dir: string;
  /** How long after the first change a board is written; later changes in that window ride along. */
  readonly delayMs?: number;
  readonly timers?: MirrorTimers;
  readonly log?: (msg: string) => void;
}

const realTimers: MirrorTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class ExportMirror {
  readonly #store: Store;
  readonly #blobs: BlobStore;
  readonly #delayMs: number;
  readonly #timers: MirrorTimers;
  readonly #log: (msg: string) => void;
  readonly #pending = new Map<string, unknown>();
  #closed = false;
  readonly dir: string;
  /** Completed writes (a counter for tests and status). */
  writes = 0;

  constructor(opts: MirrorOptions) {
    this.#store = opts.store;
    this.#blobs = opts.blobs;
    this.dir = opts.dir;
    this.#delayMs = opts.delayMs ?? 1000;
    this.#timers = opts.timers ?? realTimers;
    this.#log = opts.log ?? logger("export");
  }

  /** Where a board's mirror file lives. */
  path(board: string): string {
    return join(this.dir, `${board}.excalidraw`);
  }

  /**
   * Call after each commit to `board`. The board is written `delayMs` after the first call; calls in between
   * coalesce. The write reads the board's state at that time. Never throws.
   */
  changed(board: string): void {
    if (this.#closed || this.#pending.has(board)) return;
    if (!isBoardId(board)) {
      this.#log(`export mirror: skipping invalid board id ${JSON.stringify(board)}`);
      return;
    }
    this.#pending.set(
      board,
      this.#timers.set(() => this.#write(board), this.#delayMs),
    );
  }

  /** Writes every pending board now. */
  async flush(): Promise<void> {
    for (const board of [...this.#pending.keys()]) this.#write(board);
  }

  /** Writes what is pending and stops accepting changes. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.flush();
  }

  #write(board: string): void {
    if (!this.#pending.has(board)) return;
    this.#timers.clear(this.#pending.get(board));
    this.#pending.delete(board);
    try {
      if (!this.#store.board(board)) return; // gone since the commit: nothing to mirror
      writeExport(this.path(board), exportBoard(this.#store, this.#blobs, board));
      this.writes++;
    } catch (e) {
      this.#log(`export mirror: writing ${board} failed: ${(e as Error).message}`);
    }
  }
}
