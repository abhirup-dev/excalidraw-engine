// Outbox storage in IndexedDB (web viewer, Android, iOS web views): the queue in "outbox" keyed by outbox key, and
// recovery records in "recovery" with generated keys.
import type { OutboxStorage, Recovery, StoredOutbox } from "./outbox.ts";

const DB_VERSION = 1;

// The slice of the IndexedDB API used here, so the package type-checks without the DOM library.
interface Req<T> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
interface ObjectStore {
  get(key: string): Req<unknown>;
  put(value: unknown, key: string): Req<unknown>;
  add(value: unknown): Req<unknown>;
  getAll(): Req<unknown[]>;
}
interface Database {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { autoIncrement?: boolean }): unknown;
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
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox");
        if (!db.objectStoreNames.contains("recovery")) db.createObjectStore("recovery", { autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  }

  private async store(name: "outbox" | "recovery", mode: "readonly" | "readwrite"): Promise<ObjectStore> {
    return (await this.open()).transaction(name, mode).objectStore(name);
  }

  async load(key: string): Promise<StoredOutbox | null> {
    return ((await done((await this.store("outbox", "readonly")).get(key))) as StoredOutbox | undefined) ?? null;
  }

  async save(key: string, data: StoredOutbox): Promise<void> {
    await done((await this.store("outbox", "readwrite")).put(data, key));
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
