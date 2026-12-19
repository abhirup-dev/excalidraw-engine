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

/** What storage keeps for one outbox. */
export interface StoredOutbox {
  readonly version: 1;
  readonly epoch: string | null;
  readonly txs: readonly PendingTx[];
}

/** Edits that could not be replayed because the board's epoch changed. */
export interface Recovery {
  readonly key: string;
  /** The epoch the edits were made against, and the one the board has now. */
  readonly epoch: string | null;
  readonly newEpoch: string;
  readonly savedAt: string;
  readonly txs: readonly PendingTx[];
  /** Where the record was saved (a file path, an IndexedDB key, or a memory slot). */
  readonly location: string;
}

export interface OutboxStorage {
  load(key: string): Promise<StoredOutbox | null>;
  save(key: string, data: StoredOutbox): Promise<void>;
  /** Keeps a recovery record and says where it is. */
  saveRecovery(record: Omit<Recovery, "location">): Promise<string>;
}

export class MemoryStorage implements OutboxStorage {
  readonly data = new Map<string, StoredOutbox>();
  readonly recoveries: Omit<Recovery, "location">[] = [];
  async load(key: string): Promise<StoredOutbox | null> {
    return this.data.get(key) ?? null;
  }
  async save(key: string, data: StoredOutbox): Promise<void> {
    this.data.set(key, data);
  }
  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    this.recoveries.push(record);
    return `memory:${this.recoveries.length - 1}`;
  }
}

export interface OutboxCap {
  readonly maxOps: number;
  readonly maxBytes: number;
}
export const DEFAULT_CAP: OutboxCap = { maxOps: 5000, maxBytes: 20 * 1024 * 1024 };

export class OutboxFullError extends Error {
  constructor(readonly ops: number, readonly bytes: number) {
    super(`Outbox full: ${ops} ops (${Math.round(bytes / 1024)} KB) waiting for the engine`);
  }
}

const sizeOf = (tx: PendingTx) => new TextEncoder().encode(JSON.stringify(tx)).length;

/** A stable storage key for one board on one engine. */
export const outboxKey = (url: string, board: string) => `${url}#${board}`;

export class Outbox {
  private txs: PendingTx[] = [];
  private queueEpoch: string | null = null;
  private ops = 0;
  private bytes = 0;
  private writes: Promise<void> = Promise.resolve();
  private writeError: unknown = null;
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
    if (stored?.version === 1) {
      box.queueEpoch = stored.epoch;
      for (const tx of stored.txs) box.push(tx);
    }
    return box;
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
    const bytes = sizeOf(tx);
    if (this.ops + tx.ops.length > this.cap.maxOps || this.bytes + bytes > this.cap.maxBytes) {
      this.full = true;
      throw new OutboxFullError(this.ops, this.bytes);
    }
    if (this.txs.some((t) => t.id === tx.id)) return;
    if (!this.txs.length) this.queueEpoch = epoch;
    this.push(tx, bytes);
    this.persist();
  }

  remove(id: string): void {
    const i = this.txs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [tx] = this.txs.splice(i, 1) as [PendingTx];
    this.ops -= tx.ops.length;
    this.bytes -= sizeOf(tx);
    this.full = false;
    this.persist();
  }

  /**
   * A sync landed on `epoch`. Edits queued against a different epoch are not replayed: the queue is emptied at once
   * (so nothing stale is resent) and the edits are saved as a recovery record, before the empty queue is stored. The
   * returned promise resolves with the record once saved. Edits queued before any sync (epoch null) are kept.
   */
  settle(epoch: string): Promise<Recovery> | null {
    const stale = this.txs.length > 0 && this.queueEpoch !== null && this.queueEpoch !== epoch;
    if (!stale) {
      if (this.queueEpoch !== epoch) {
        this.queueEpoch = epoch;
        this.persist();
      }
      return null;
    }
    const record = {
      key: this.key,
      epoch: this.queueEpoch,
      newEpoch: epoch,
      savedAt: new Date().toISOString(),
      txs: this.txs,
    };
    this.txs = [];
    this.ops = 0;
    this.bytes = 0;
    this.full = false;
    this.queueEpoch = epoch;
    const saved = this.writes.then(() => this.storage.saveRecovery(record));
    this.writes = saved.then(
      () => undefined,
      (e) => {
        this.writeError ??= e;
      },
    );
    this.persist();
    return saved.then((location) => ({ ...record, location }));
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

  /** Writes the whole queue, in order behind earlier writes. */
  private persist(): void {
    const data: StoredOutbox = { version: 1, epoch: this.queueEpoch, txs: [...this.txs] };
    this.writes = this.writes
      .then(() => this.storage.save(this.key, data))
      .catch((e) => {
        this.writeError ??= e;
      });
  }
}
