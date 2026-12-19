// Outbox storage in IndexedDB (web viewer, Android, iOS web views): one record per queued transaction in "tx"
// (key [outbox key, seq], indexed by outbox key), each outbox's epoch in "meta", and recovery records in "recovery"
// with generated keys.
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
  index(name: string): { getAll(key: Key): Req<unknown[]> };
  createIndex(name: string, keyPath: string): unknown;
}
interface Database {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { autoIncrement?: boolean; keyPath?: string | string[] }): ObjectStore;
  deleteObjectStore(name: string): void;
  transaction(name: string, mode: "readonly" | "readwrite"): { objectStore(name: string): ObjectStore };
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

  async putTx(key: string, seq: number, tx: PendingTx): Promise<void> {
    await done((await this.store("tx", "readwrite")).put({ key, seq, tx }));
  }

  async deleteTx(key: string, seq: number): Promise<void> {
    await done((await this.store("tx", "readwrite")).delete([key, seq]));
  }

  async setEpoch(key: string, epoch: string | null): Promise<void> {
    await done((await this.store("meta", "readwrite")).put({ epoch }, key));
  }

  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    const id = await done((await this.store("recovery", "readwrite")).add(record));
    return `indexeddb:${this.name}/recovery/${String(id)}`;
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
