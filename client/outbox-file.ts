// Outbox storage in a directory (CLI, Herdr mod, tests): one JSON file per outbox, written atomically, and one file
// per recovery record. Node and Bun only; browsers use client/outbox-idb.ts.
import { randomId } from "./id.ts";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OutboxStorage, Recovery, StoredOutbox } from "./outbox.ts";

/** File-name-safe form of a key (keys hold URLs and board ids). */
const slug = (key: string) => key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 160);

export class FileStorage implements OutboxStorage {
  constructor(readonly dir: string) {}

  path(key: string): string {
    return join(this.dir, `outbox-${slug(key)}.json`);
  }

  async load(key: string): Promise<StoredOutbox | null> {
    try {
      return JSON.parse(await readFile(this.path(key), "utf8")) as StoredOutbox;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async save(key: string, data: StoredOutbox): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.path(key);
    const tmp = `${target}.${randomId()}.tmp`;
    await writeFile(tmp, JSON.stringify(data));
    await rename(tmp, target);
  }

  async saveRecovery(record: Omit<Recovery, "location">): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const stamp = record.savedAt.replace(/[:.]/g, "-");
    const file = join(this.dir, `recovery-${slug(record.key)}-${stamp}.json`);
    await writeFile(file, JSON.stringify(record, null, 2));
    return file;
  }
}
