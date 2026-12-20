// The client's durable queue of unacknowledged transactions (docs/PLATFORM-PROPOSAL.md "Offline outbox",
// docs/PROTOCOL-v2.md "Client session"). The session reads and writes it synchronously; a pluggable storage keeps a
// copy (memory here; client/outbox-file.ts and client/outbox-idb.ts for disk and browsers) so queued edits survive a
// reload or a crash. The queue remembers the epoch its edits were made against: after an epoch change they are not
// replayed but saved as a recovery record for the user.
import type { Op } from "../src/protocol/index.ts";

/** A transaction waiting for its ack, in send order. */
export interface PendingTx {
  readonly id: string;
  readonly ops: readonly Op[];
  readonly ifRev?: number;
  readonly undoGroup?: string;
}

/** One queued transaction as storage keeps it: `seq` orders the queue. */
export interface StoredTx {
  readonly seq: number;
  readonly tx: PendingTx;
}

/** What storage holds for one outbox: the epoch its edits were made against and one record per transaction. */
export interface StoredOutbox {
  readonly epoch: string | null;
  /** In `seq` order. */
  readonly txs: readonly StoredTx[];
}

/**
 * Edits that could not be replayed: the board's epoch changed, or one transaction is more than the engine takes as
 * a frame.
 */
export interface Recovery {
  readonly reason?: "too_large";
  readonly key: string;
  /** The epoch the edits were made against, and the one the board has now. */
  readonly epoch: string | null;
  readonly newEpoch: string;
  readonly savedAt: string;
  readonly txs: readonly PendingTx[];
  /** Where the record was saved (a file path, an IndexedDB key, or a memory slot). */
  readonly location: string;
}

/**
 * Durable storage for outboxes. Every queue change is one small write: a transaction's record is added when it is
 * queued and removed when it is acknowledged; nothing rewrites the whole queue.
 */
export interface OutboxStorage {
  /** The outbox stored under `key`, or null when there is none. */
  authorize?(key: string, send: () => void, replay?: PendingTx, conflict?: () => void): Promise<void>;
  load(key: string): Promise<StoredOutbox | null>;
  /** Stores one transaction's record. */
  putTx(key: string, seq: number, tx: PendingTx): Promise<void>;
  /** Removes one transaction's record (nothing when it is not there). */
  deleteTx(key: string, seq: number): Promise<void>;
  /** Records the epoch the queued edits were made against. */
  setEpoch(key: string, epoch: string | null): Promise<void>;
  /** Keeps a recovery record and says where it is. */
  saveRecovery(record: Omit<Recovery, "location">): Promise<string>;
}

export class MemoryStorage implements OutboxStorage {
  readonly data = new Map<string, { epoch: string | null; txs: Map<number, PendingTx> }>();
  readonly recoveries: Omit<Recovery, "location">[] = [];
  private entry(key: string) {
    let e = this.data.get(key);
    if (!e) this.data.set(key, (e = { epoch: null, txs: new Map() }));
    return e;
  }
  async load(key: string): Promise<StoredOutbox | null> {
    const e = this.data.get(key);
    if (!e) return null;
    const txs = [...e.txs].sort(([a], [b]) => a - b).map(([seq, tx]) => ({ seq, tx }));
    return { epoch: e.epoch, txs };
  }
  async putTx(key: string, seq: number, tx: PendingTx): Promise<void> {
    this.entry(key).txs.set(seq, tx);
  }
  async deleteTx(key: string, seq: number): Promise<void> {
    this.data.get(key)?.txs.delete(seq);
  }
  async setEpoch(key: string, epoch: string | null): Promise<void> {
    this.entry(key).epoch = epoch;
  }
  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    this.recoveries.push(record);
    return `memory:${this.recoveries.length - 1}`;
  }
}

/**
 * Who holds which outbox. Two tabs (or windows) on the same board must not share one queue: each holds its own slot
 * for as long as it is open. `tryHold` answers a release function, or null when someone else holds `name`.
 */
export interface OutboxLocks {
  prioritize?(keys: string[]): Promise<string[]>;
  tryHold(name: string): Promise<(() => void) | null>;
}

/** Locks within one process (the CLI, a Herdr mod, tests). */
export function memoryLocks(): OutboxLocks {
  const held = new Set<string>();
  return {
    async tryHold(name) {
      if (held.has(name)) return null;
      held.add(name);
      return () => held.delete(name);
    },
  };
}

export interface LeaseOptions {
  /** A lease not renewed for this long is free (a tab that closed without releasing). Default 15 s. */
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

export interface OutboxCap {
  readonly maxOps: number;
  readonly maxBytes: number;
}
export const DEFAULT_CAP: OutboxCap = { maxOps: 5000, maxBytes: 20 * 1024 * 1024 };

export class OutboxSlotsBusy extends Error {}

export class OutboxFullError extends Error {
  constructor(
    readonly ops: number,
    readonly bytes: number,
  ) {
    super(`Outbox full: ${ops} ops (${Math.round(bytes / 1024)} KB) waiting for the engine`);
  }
}

const sizeOf = (tx: PendingTx) => new TextEncoder().encode(JSON.stringify(tx)).length;

/** The storage key for one board on one engine (slot 0; a second tab's outbox is `<key>#2`, and so on). */
export const outboxKey = (url: string, board: string) => `${url}#${board}`;

/** Slots a board's outboxes may use: more open tabs than this share the last one's lock wait. */
export const MAX_SLOTS = 16;

export class Outbox {
  private txs: PendingTx[] = [];
  /** Storage record number of each queued transaction, by id. */
  private readonly seqs = new Map<string, number>();
  private nextSeq = 1;
  private queueEpoch: string | null = null;
  private storedEpoch: string | null = null;
  private ops = 0;
  private bytes = 0;
  private writes: Promise<void> = Promise.resolve();
  private writeError: unknown = null;
  private recoveryFailed = false;
  private quarantine: Error | null = null;
  private release: (() => void) | null = null;
  /** The last storage write failure, while it can still matter (queued edits may not survive a reload). */
  storageError: string | null = null;
  /** Called when `storageError` changes (the session shows it in its status). */
  onStorageError: (() => void) | null = null;
  /** An add was refused for the cap; cleared when anything is acknowledged. */
  full = false;

  private constructor(
    readonly key: string,
    private readonly storage: OutboxStorage,
    readonly cap: OutboxCap,
  ) {}

  /** An outbox that lives only in memory (lost on reload). */
  static memory(cap: Partial<OutboxCap> = {}): Outbox {
    return new Outbox("memory", new MemoryStorage(), { ...DEFAULT_CAP, ...cap });
  }

  /** Loads (or starts) the outbox stored under `key`. */
  static async open(storage: OutboxStorage, key: string, cap: Partial<OutboxCap> = {}): Promise<Outbox> {
    const box = new Outbox(key, storage, { ...DEFAULT_CAP, ...cap });
    const stored = await storage.load(key);
    if (stored) {
      box.queueEpoch = box.storedEpoch = stored.epoch;
      for (const { seq, tx } of stored.txs) {
        if (box.seqs.has(tx.id)) continue;
        box.push(tx);
        box.seqs.set(tx.id, seq);
        box.nextSeq = Math.max(box.nextSeq, seq + 1);
      }
    }
    return box;
  }

  /**
   * Opens this tab's own outbox for `base` (outboxKey): the first slot no other tab holds, held until `close()`.
   * Two tabs on one board keep
   * separate queues and never overwrite each other.
   */
  static async claim(
    storage: OutboxStorage,
    base: string,
    locks: OutboxLocks,
    cap: Partial<OutboxCap> = {},
  ): Promise<Outbox> {
    const keys = Array.from({ length: MAX_SLOTS }, (_, i) => (i === 0 ? base : `${base}#${i + 1}`));
    for (const key of locks.prioritize ? await locks.prioritize(keys) : keys) {
      const release = await locks.tryHold(key);
      if (!release) continue;
      try {
        const box = await Outbox.open(storage, key, cap);
        box.release = release;
        return box;
      } catch (error) {
        try {
          await release();
        } catch {
          // Renewal has stopped. The lease can expire if storage also refused cleanup.
        }
        throw error;
      }
    }
    throw new OutboxSlotsBusy(`Every outbox slot for ${base} is held by another tab (${MAX_SLOTS} at most)`);
  }

  /** Gives up this outbox's slot (after the last write lands); it stays in storage for whoever claims the slot. */
  async close(): Promise<void> {
    await this.writes;
    await this.release?.();
    this.release = null;
  }

  sendWhenOwned(send: () => void, replay?: PendingTx, conflict?: () => void): void {
    if (!this.storage.authorize) return send();
    const authorize = this.storage.authorize.bind(this.storage);
    this.write(() => authorize(this.key, send, replay, conflict));
  }

  get guardedReplay() {
    return !!this.storage.authorize;
  }

  list(): readonly PendingTx[] {
    return this.txs;
  }

  get epoch(): string | null {
    return this.queueEpoch;
  }

  /** Total ops and serialized bytes queued. */
  get size(): { readonly ops: number; readonly bytes: number } {
    return { ops: this.ops, bytes: this.bytes };
  }

  /** Queues a transaction made against `epoch` (null when the client has not synced yet). Throws at the cap. */
  add(tx: PendingTx, epoch: string | null): void {
    if (this.quarantine) throw this.quarantine;
    const bytes = sizeOf(tx);
    if (this.ops + tx.ops.length > this.cap.maxOps || this.bytes + bytes > this.cap.maxBytes) {
      this.full = true;
      throw new OutboxFullError(this.ops, this.bytes);
    }
    if (this.seqs.has(tx.id)) return;
    if (!this.txs.length) this.setEpoch(epoch);
    const seq = this.nextSeq++;
    this.push(tx, bytes);
    this.seqs.set(tx.id, seq);
    this.write(() => this.storage.putTx(this.key, seq, tx));
  }

  remove(id: string): void {
    const i = this.txs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [tx] = this.txs.splice(i, 1) as [PendingTx];
    const seq = this.seqs.get(id) as number;
    this.seqs.delete(id);
    this.ops -= tx.ops.length;
    this.bytes -= sizeOf(tx);
    this.full = false;
    this.write(() => this.storage.deleteTx(this.key, seq));
  }

  /**
   * A sync landed on `epoch`. Edits queued against a different epoch are not replayed: the queue is emptied at once
   * (so nothing stale is resent) and the edits are saved as a recovery record, before their records are removed. The
   * returned promise resolves with the record once saved. Edits queued before any sync (epoch null) are kept.
   */
  private superseded = false;
  requireRecovery() {
    this.superseded = true;
  }

  settle(epoch: string): Promise<Recovery> | null {
    const stale = this.txs.length > 0 && (this.superseded || (this.queueEpoch !== null && this.queueEpoch !== epoch));
    this.superseded = false;
    if (!stale) {
      this.setEpoch(epoch);
      return null;
    }
    const record = {
      key: this.key,
      epoch: this.queueEpoch,
      newEpoch: epoch,
      savedAt: new Date().toISOString(),
      txs: this.txs,
    };
    const seqs = [...this.seqs.values()];
    this.txs = [];
    this.seqs.clear();
    this.ops = 0;
    this.bytes = 0;
    this.full = false;
    let location = "";
    // Publish the new epoch only after every old row has a durable recovery copy
    // and has been removed. Further writes must never bypass a failed transition.
    this.queueEpoch = this.storedEpoch = epoch;
    const saved = this.write(async () => {
      try {
        location = await this.storage.saveRecovery(record);
        for (const seq of seqs) await this.storage.deleteTx(this.key, seq);
        await this.storage.setEpoch(this.key, epoch);
      } catch (error) {
        this.quarantine = new Error(`Recovery failed. Reload before editing: ${String(error)}`);
        throw this.quarantine;
      }
    });
    return saved.then((ok) => {
      if (!ok) throw this.writeError;
      return { ...record, location };
    });
  }

  /**
   * One queued transaction is too large for the engine: sent, it would be refused as a frame and the socket
   * closed, again after every reconnect. It leaves the queue and is saved as a recovery record, as superseded edits
   * are; the rest of the queue stays and is replayed past it. Nothing happens for an id that is not queued.
   */
  recover(id: string, epoch: string): Promise<Recovery> | null {
    const tx = this.txs.find((t) => t.id === id);
    if (!tx) return null;
    const record = {
      key: this.key,
      epoch: this.queueEpoch,
      newEpoch: epoch,
      savedAt: new Date().toISOString(),
      reason: "too_large" as const,
      txs: [tx],
    };
    const seq = this.seqs.get(id) as number;
    // A new list, not a splice: the session's replay loops over `list()` (the live array) and sends what follows.
    this.txs = this.txs.filter((t) => t !== tx);
    this.seqs.delete(id);
    this.ops -= tx.ops.length;
    this.bytes -= sizeOf(tx);
    this.full = false;
    let location = "";
    // The record is durable before the row goes. A failed save leaves the row: it is recovered again after a reload.
    const saved = this.write(async () => {
      try {
        location = await this.storage.saveRecovery(record);
        await this.storage.deleteTx(this.key, seq);
      } catch (error) {
        // A later acknowledgement cannot fix the missing recovery copy.
        this.recoveryFailed = true;
        throw error;
      }
    });
    return saved.then((ok) => {
      if (!ok) throw this.writeError;
      return { ...record, location };
    });
  }

  /** Waits for every write so far to reach storage; rethrows the first write error. */
  async flush(): Promise<void> {
    await this.writes;
    if (this.writeError) throw this.writeError;
  }

  private push(tx: PendingTx, bytes = sizeOf(tx)): void {
    this.txs.push(tx);
    this.ops += tx.ops.length;
    this.bytes += bytes;
  }

  private setEpoch(epoch: string | null): void {
    this.queueEpoch = epoch;
    if (epoch === this.storedEpoch) return;
    this.storedEpoch = epoch;
    this.write(() => this.storage.setEpoch(this.key, epoch));
  }

  /**
   * Runs one storage write after the earlier ones. A failure is kept for flush() and shown as `storageError` until
   * the queue is empty again (then nothing queued can be lost). Resolves true when the write succeeded.
   */
  private write(op: () => Promise<void>): Promise<boolean> {
    const done = this.writes
      .then(() => {
        if (this.quarantine) throw this.quarantine;
        return op();
      })
      .then(
        () => {
          if (this.storageError !== null && !this.recoveryFailed && !this.txs.length) this.setStorageError(null);
          return true;
        },
        (e) => {
          this.writeError ??= e;
          this.setStorageError(`Could not save queued edits: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        },
      );
    this.writes = done.then(() => undefined);
    return done;
  }

  private setStorageError(error: string | null): void {
    this.storageError = error;
    this.onStorageError?.();
  }
}
