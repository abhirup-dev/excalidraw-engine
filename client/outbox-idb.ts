// Outbox storage in IndexedDB (web viewer, Android, iOS web views): one record per queued transaction in "tx"
// (key [outbox key, seq], indexed by outbox key), each outbox's epoch in "meta", and recovery records in "recovery"
// with generated keys.
import { randomId } from "./id.ts";
import { Outbox, slotKeys, type LeaseOptions } from "./outbox.ts";
import type { OutboxStorage, PendingTx, Recovery, StoredOutbox } from "./outbox.ts";

// 2: one record per transaction (version 1 stored each whole queue in "outbox"; nothing shipped used it).
const DB_VERSION = 2;

// The slice of the IndexedDB API used here, so the package type-checks without the DOM library.
interface Req<T> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
type Key = string | number | readonly (string | number)[];
interface ObjectStore {
  get(key: Key): Req<unknown>;
  put(value: unknown, key?: Key): Req<unknown>;
  add(value: unknown): Req<unknown>;
  delete(key: Key): Req<unknown>;
  getAll(): Req<unknown[]>;
  index(name: string): { count(key: Key): Req<number>; getAll(key: Key): Req<unknown[]> };
  createIndex(name: string, keyPath: string): unknown;
}
interface Database {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { autoIncrement?: boolean; keyPath?: string | string[] }): ObjectStore;
  deleteObjectStore(name: string): void;
  transaction(
    name: string | string[],
    mode: "readonly" | "readwrite",
  ): {
    objectStore(name: string): ObjectStore;
    oncomplete: (() => void) | null;
    onabort: (() => void) | null;
    readonly error: unknown;
    abort(): void;
  };
  close(): void;
}
export interface IdbFactoryLike {
  open(name: string, version: number): Req<Database> & { onupgradeneeded: (() => void) | null };
}

const done = <T>(req: Req<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

// Acknowledgements remove queue rows. Keep the last writer slot separately so
// an older lease cannot replay over a newer edit after that row has gone.
function targets(tx: PendingTx): string[] {
  return tx.ops.flatMap((op) => {
    switch (op.op) {
      case "create":
        return ["element:" + op.element.id];
      case "set":
        return ["element:" + op.id];
      case "restore":
      case "delete":
        return op.ids.map((id) => "element:" + id);
      case "snapshot.save":
        return ["snapshot:" + op.name];
      case "block.put":
        return ["block:" + op.block.id];
      case "block.delete":
        return ["block:" + op.id];
      default:
        return [];
    }
  });
}

export class IndexedDbStorage implements OutboxStorage {
  private db: Promise<Database> | null = null;

  constructor(
    readonly name = "agent-boards-outbox",
    private readonly idb: IdbFactoryLike = (globalThis as { indexedDB?: IdbFactoryLike }).indexedDB as IdbFactoryLike,
  ) {}

  private open(): Promise<Database> {
    this.db ??= new Promise((resolve, reject) => {
      const req = this.idb.open(this.name, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (db.objectStoreNames.contains("outbox")) db.deleteObjectStore("outbox");
        if (!db.objectStoreNames.contains("tx"))
          db.createObjectStore("tx", { keyPath: ["key", "seq"] }).createIndex("key", "key");
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        if (!db.objectStoreNames.contains("recovery")) db.createObjectStore("recovery", { autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  }

  private async store(name: "tx" | "meta" | "recovery", mode: "readonly" | "readwrite"): Promise<ObjectStore> {
    return (await this.open()).transaction(name, mode).objectStore(name);
  }

  async load(key: string): Promise<StoredOutbox | null> {
    const meta = (await done((await this.store("meta", "readonly")).get(key))) as { epoch: string | null } | undefined;
    const rows = (await done((await this.store("tx", "readonly")).index("key").getAll(key))) as {
      seq: number;
      tx: PendingTx;
    }[];
    if (!meta && !rows.length) return null;
    const txs = rows.map((r) => ({ seq: r.seq, tx: r.tx })).sort((a, b) => a.seq - b.seq);
    return { epoch: meta?.epoch ?? null, txs };
  }

  // Lease keys are arrays so they never collide with string epoch keys. A new
  // connection gets a fresh nonce even if the browser copied sessionStorage.
  private base?: string;
  private owner?: string;
  private now = Date.now;
  private ttl = 15000;

  private async locked<T>(
    key: string,
    stores: string[],
    fn: (t: ReturnType<Database["transaction"]>, lease?: { owner: string; until: number }) => T,
    check = true,
  ): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(["meta", ...stores], "readwrite");
      let value: T;
      t.oncomplete = () => resolve(value);
      t.onabort = () => reject(t.error ?? new Error("Outbox transaction aborted"));
      const request = t.objectStore("meta").get([key]);
      request.onsuccess = () => {
        try {
          const lease = request.result as { owner: string; until: number } | undefined;
          if (check && this.owner && lease?.owner !== this.owner)
            throw new Error("Outbox ownership expired. Reload to reconnect.");
          value = fn(t, lease);
        } catch (error) {
          t.abort();
          reject(error);
        }
      };
    });
  }

  async claim(base: string, opts: LeaseOptions = {}, pendingOnly = false): Promise<Outbox> {
    if (this.owner) throw new Error("Use one storage connection per tab");
    this.base = base;
    const owner = (this.owner = randomId());
    this.now = opts.now ?? Date.now;
    this.ttl = opts.ttlMs ?? 15000;
    const every = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    const stop = opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
    const box = await Outbox.claim(this, base, {
      prioritize: async (keys) => {
        const index = (await this.store("tx", "readonly")).index("key");
        const counts = await Promise.all(keys.map((key) => done(index.count(key))));
        if (pendingOnly) return keys.filter((_, i) => counts[i]);
        return keys.filter((_, i) => counts[i]).concat(keys.filter((_, i) => !counts[i]));
      },
      tryHold: async (key) => {
        const renew = (first: boolean) =>
          this.locked(
            key,
            [],
            (t, lease) => {
              if (first && lease && lease.until > this.now()) return false;
              t.objectStore("meta").put({ owner, until: this.now() + this.ttl }, [key]);
              return true;
            },
            !first,
          );
        if (!(await renew(true))) return null;
        const timer = every(() => void renew(false).catch(() => stop(timer)), Math.max(1, Math.floor(this.ttl / 3)));
        return async () => {
          stop(timer);
          await this.locked(
            key,
            [],
            (t, lease) => {
              if (lease?.owner === owner) t.objectStore("meta").delete([key]);
            },
            false,
          );
        };
      },
    });
    try {
      if (box.list().length) {
        const meta = await this.store("meta", "readonly");
        const ids = [...new Set(box.list().flatMap(targets))];
        const writers = await Promise.all(ids.map((id) => done(meta.get([base, "writer", id]))));
        if (writers.some((writer) => writer !== undefined && writer !== box.key)) box.requireRecovery();
      }
      return box;
    } catch (error) {
      await box.close();
      throw error;
    }
  }

  async authorize(key: string, send: () => void, replay?: PendingTx, conflict?: () => void): Promise<void> {
    await this.locked(key, [], (t) => {
      const base = this.base;
      if (!replay || !base) return send();
      // Check in the same transaction as lease ownership and socket send, even
      // if the handshake or reconnect happened much later than claim().
      const ids = [...new Set(targets(replay))];
      let remaining = ids.length,
        stale = false;
      if (!remaining) return send();
      for (const id of ids) {
        const request = t.objectStore("meta").get([base, "writer", id]);
        request.onsuccess = () => {
          if (request.result !== undefined && request.result !== key) stale = true;
          if (!--remaining) {
            if (stale) conflict?.();
            else send();
          }
        };
      }
    });
  }

  async putTx(key: string, seq: number, tx: PendingTx): Promise<void> {
    await this.locked(key, ["tx"], (t) => {
      t.objectStore("tx").put({ key, seq, tx });
      if (this.base) for (const id of targets(tx)) t.objectStore("meta").put(key, [this.base, "writer", id]);
    });
  }

  async deleteTx(key: string, seq: number): Promise<void> {
    await this.locked(key, ["tx"], (t) => t.objectStore("tx").delete([key, seq]));
  }

  async setEpoch(key: string, epoch: string | null): Promise<void> {
    await this.locked(key, [], (t) => t.objectStore("meta").put({ epoch }, key));
  }

  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    const req = await this.locked(record.key, ["recovery"], (t) => t.objectStore("recovery").add(record));
    return `indexeddb:${this.name}/recovery/${String(req.result)}`;
  }

  /** Queued transaction count across all slots of `base` (exact board address), optionally excluding one slot. */
  async pendingCount(base: string, excludeKey?: string): Promise<number> {
    const index = (await this.store("tx", "readonly")).index("key");
    const keys = slotKeys(base).filter((k) => k !== excludeKey);
    const counts = await Promise.all(keys.map((k) => done(index.count(k))));
    return counts.reduce((sum, n) => sum + n, 0);
  }

  /** Every recovery record kept, oldest first (for a surface's "recovered edits" screen). */
  async recoveries(): Promise<Omit<Recovery, "location">[]> {
    return (await done((await this.store("recovery", "readonly")).getAll())) as Omit<Recovery, "location">[];
  }

  close(): void {
    void this.db?.then((db) => db.close());
    this.db = null;
  }
}
