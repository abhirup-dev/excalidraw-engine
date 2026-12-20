// Outbox storage in a directory (CLI, Herdr mod, tests): one directory per outbox holding its epoch and one small
// JSON file per queued transaction (each written atomically, removed on ack), and one file per recovery record.
// Node and Bun only; browsers use client/outbox-idb.ts.
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomId } from "./id.ts";
import type { OutboxStorage, PendingTx, Recovery, StoredOutbox, StoredTx } from "./outbox.ts";

/** File-name-safe form of a key (keys hold URLs and board ids). */
const slug = (key: string) => key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 160);
const TX = /^tx-(\d+)\.json$/;
const txName = (seq: number) => `tx-${String(seq).padStart(12, "0")}.json`;

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export class FileStorage implements OutboxStorage {
  constructor(readonly dir: string) {}

  /** The directory that holds one outbox. */
  path(key: string): string {
    return join(this.dir, `outbox-${slug(key)}`);
  }

  async load(key: string): Promise<StoredOutbox | null> {
    const dir = this.path(key);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    const meta = await readJson<{ epoch: string | null }>(join(dir, "epoch.json"));
    const txs: StoredTx[] = [];
    for (const name of names) {
      const m = TX.exec(name);
      if (!m) continue;
      const tx = await readJson<PendingTx>(join(dir, name));
      if (tx) txs.push({ seq: Number(m[1]), tx });
    }
    txs.sort((a, b) => a.seq - b.seq);
    return { epoch: meta?.epoch ?? null, txs };
  }

  private async atomic(key: string, name: string, data: unknown): Promise<void> {
    const dir = this.path(key);
    await mkdir(dir, { recursive: true });
    const target = join(dir, name);
    const tmp = `${target}.${randomId()}.tmp`;
    await writeFile(tmp, JSON.stringify(data));
    await rename(tmp, target);
  }

  putTx(key: string, seq: number, tx: PendingTx): Promise<void> {
    return this.atomic(key, txName(seq), tx);
  }

  async deleteTx(key: string, seq: number): Promise<void> {
    await rm(join(this.path(key), txName(seq)), { force: true });
  }

  setEpoch(key: string, epoch: string | null): Promise<void> {
    return this.atomic(key, "epoch.json", { epoch });
  }

  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const stamp = record.savedAt.replace(/[:.]/g, "-");
    const file = join(this.dir, `recovery-${slug(record.key)}-${stamp}-${randomId()}.json`);
    await writeFile(file, JSON.stringify(record, null, 2));
    return file;
  }
}
