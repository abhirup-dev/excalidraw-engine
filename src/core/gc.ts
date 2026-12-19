// Garbage collection and the resume horizon (docs/PLATFORM-PROPOSAL.md sections 2.2-2.4).
// Tombstones stay for the board's horizon (default 30 days, D9) so a returning client can learn about deletes.
// After that they are removed, and the board's gcRev records the newest removed delete: a client resuming from an
// older revision can't be told about it and gets a full snapshot instead.
import type { BoardRow, Store } from "./store.ts";

/** How long tx rows (resend dedupe and audit) are kept (section 2.3: acks remembered for 7 days). */
export const TX_RETENTION_MS = 7 * 24 * 3600 * 1000;

export interface GcOptions {
  readonly now?: number;
  /** Overrides the board's own horizon for this run. */
  readonly horizonMs?: number;
  readonly txRetentionMs?: number;
}

export interface GcReport {
  readonly board: string;
  /** Ids of the tombstones removed. */
  readonly purged: readonly string[];
  /** The board's resume horizon after this run. */
  readonly gcRev: number;
  readonly trimmedTx: number;
}

/** Removes the board's tombstones older than its horizon and tx rows past retention, atomically. */
export function collectGarbage(store: Store, board: string, options: GcOptions = {}): GcReport | null {
  const now = options.now ?? Date.now();
  return store.atomic(() => {
    const row = store.board(board);
    if (!row) return null;
    const horizon = options.horizonMs ?? row.gcHorizonMs;
    const { ids, maxRev } = store.purgeTombstones(board, now - horizon);
    if (ids.length) store.setGcRev(board, maxRev);
    const trimmedTx = store.trimTx(board, now - (options.txRetentionMs ?? TX_RETENTION_MS));
    return { board, purged: ids, gcRev: Math.max(row.gcRev, maxRev), trimmedTx };
  });
}

/** One collection pass over every board in the store; boards with nothing to do are left out of the result. */
export function collectAll(store: Store, options: GcOptions = {}): GcReport[] {
  const out: GcReport[] = [];
  for (const { id } of store.boardList()) {
    const r = collectGarbage(store, id, options);
    if (r && (r.purged.length || r.trimmedTx)) out.push(r);
  }
  return out;
}

/**
 * Whether a client that last saw `since` can catch up with a delta of everything changed after `since.rev`
 * (tombstones included). False means it needs a full snapshot: other epoch, a revision from the future, or one
 * older than the newest garbage-collected delete.
 */
export function resumable(board: Pick<BoardRow, "epoch" | "rev" | "gcRev">, since: { epoch: string; rev: number }) {
  return since.epoch === board.epoch && since.rev >= board.gcRev && since.rev <= board.rev;
}
