// The board store's SQLite schema (docs/PLATFORM-PROPOSAL.md section 2.4) and its numbered migrations.
// PRAGMA user_version holds the schema number. A database newer than this engine is refused, never touched.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Migration n (1-based) brings user_version from n-1 to n. Append only; never edit a shipped migration. */
export const MIGRATIONS: readonly string[] = [
  // 1: the canonical store. threads and messages (comments, eng-2xt.4.5), clients and grants (Phase 3 roles) are
  // reserved: created here, used by nothing yet (docs/ARCHITECTURE.md, "Persistence").
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    epoch TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    gc_horizon_ms INTEGER NOT NULL,
    extras TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE elements (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    version INTEGER NOT NULL,
    nonce INTEGER NOT NULL,
    ord TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    changed_rev INTEGER NOT NULL,
    changed_by TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (board, id)
  ) WITHOUT ROWID;
  CREATE INDEX elements_changed ON elements(board, changed_rev);
  CREATE TABLE blocks (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    members TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    changed_rev INTEGER NOT NULL,
    PRIMARY KEY (board, id)
  ) WITHOUT ROWID;
  CREATE TABLE blobs (
    hash TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE files (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    hash TEXT NOT NULL REFERENCES blobs(hash),
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (board, file_id)
  ) WITHOUT ROWID;
  CREATE INDEX files_hash ON files(hash);
  CREATE TABLE snapshots (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    rev INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    content BLOB NOT NULL,
    PRIMARY KEY (board, name)
  ) WITHOUT ROWID;
  CREATE TABLE threads (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ids TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    changed_rev INTEGER NOT NULL,
    PRIMARY KEY (board, id)
  ) WITHOUT ROWID;
  CREATE TABLE messages (
    board TEXT NOT NULL,
    thread TEXT NOT NULL,
    id TEXT NOT NULL,
    text TEXT NOT NULL,
    links TEXT NOT NULL DEFAULT '[]',
    author TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    deleted INTEGER NOT NULL DEFAULT 0,
    changed_rev INTEGER NOT NULL,
    PRIMARY KEY (board, thread, id),
    FOREIGN KEY (board, thread) REFERENCES threads(board, id) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE TABLE tx (
    board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    rev INTEGER NOT NULL,
    epoch TEXT NOT NULL,
    client TEXT NOT NULL DEFAULT '',
    tx_id TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '{}',
    at INTEGER NOT NULL,
    summary TEXT NOT NULL DEFAULT '{}',
    ack TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (board, rev)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX tx_dedupe ON tx(board, client, tx_id);
  CREATE INDEX tx_at ON tx(at);
  CREATE TABLE clients (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '',
    last_seen INTEGER NOT NULL
  );
  CREATE TABLE grants (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    board TEXT,
    role TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_used_at INTEGER
  );
  `,
  // 2: resume horizon. The highest changed_rev of any tombstone garbage collection removed; a client resuming from
  // an older revision may have missed that delete and needs a full snapshot.
  `ALTER TABLE boards ADD COLUMN gc_rev INTEGER NOT NULL DEFAULT 0;`,
  // 3: field clocks. Per element, the clock and client of the last change to each field a set named, so a set with
  // a stale base can tell which fields another writer changed in the meantime (conflict flag, section 2.3).
  `ALTER TABLE elements ADD COLUMN fields TEXT NOT NULL DEFAULT '{}';`,
  // 4: file revisions. The revision at which a board's fileId last pointed at new bytes, so a resume delta can name
  // the files that changed since the client's revision (an id re-pointed without any element changing included).
  `ALTER TABLE files ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE boards ADD COLUMN discussion_version INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE boards ADD COLUMN discussion_labels TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE messages ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE threads ADD COLUMN position INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE snapshot_files (
    board TEXT NOT NULL, name TEXT NOT NULL, file_id TEXT NOT NULL,
    hash TEXT NOT NULL REFERENCES blobs(hash), created_at INTEGER NOT NULL,
    PRIMARY KEY (board,name,file_id),
    FOREIGN KEY (board,name) REFERENCES snapshots(board,name) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE INDEX snapshot_files_hash ON snapshot_files(hash);`,
  `ALTER TABLE snapshots ADD COLUMN element_count INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE noop_receipts (
     board TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
     client TEXT NOT NULL, tx_id TEXT NOT NULL, at INTEGER NOT NULL, receipt TEXT NOT NULL,
     PRIMARY KEY(board,client,tx_id)
   ) WITHOUT ROWID;`,
];

export function pinSnapshotFiles(
  db: Database,
  board: string,
  name: string,
  elements: readonly { type: string; fileId?: unknown }[],
) {
  db.query("DELETE FROM snapshot_files WHERE board=? AND name=?").run(board, name);
  const pin = db.query(
    "INSERT OR IGNORE INTO snapshot_files SELECT board,?,file_id,hash,created_at FROM files WHERE board=? AND file_id=?",
  );
  for (const el of elements) if (el.type === "image" && typeof el.fileId === "string") pin.run(name, board, el.fileId);
}

export const SCHEMA_VERSION = MIGRATIONS.length;

export class SchemaTooNew extends Error {
  override readonly name = "SchemaTooNew";
  constructor(
    readonly path: string,
    readonly found: number,
    readonly supported: number,
  ) {
    super(
      `${path} has schema ${found}, but this engine understands up to ${supported}. Upgrade the engine; the database was not changed.`,
    );
  }
}

/** A database older than this engine, opened where migrating is not allowed (a CLI read; see openReadOnly). */
export class SchemaTooOld extends Error {
  override readonly name = "SchemaTooOld";
  constructor(
    readonly path: string,
    readonly found: number,
    readonly supported: number,
  ) {
    super(
      `${path} has schema ${found}, older than this engine's ${supported}, and reading does not migrate it. Start the engine (excalidraw daemon restart) to upgrade it, then try again; the database was not changed.`,
    );
  }
}

export const userVersion = (db: Database): number =>
  (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

/**
 * Opens (creating if needed) the store at `path` and runs pending migrations, each in its own transaction.
 * `migrations` is injectable for tests. `:memory:` works.
 */
export function openDatabase(path: string, migrations: readonly string[] = MIGRATIONS): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true, strict: true });
  try {
    const found = userVersion(db);
    if (found > migrations.length) throw new SchemaTooNew(path, found, migrations.length);
    db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    for (let v = found; v < migrations.length; v++) {
      db.transaction(() => {
        db.exec(migrations[v] as string);
        // Older scenes only have file IDs. Pin the bytes still available at upgrade.
        if (v === 5 || v === 6)
          for (const row of db.query("SELECT board,name,content FROM snapshots").iterate() as Iterable<{
            board: string;
            name: string;
            content: Uint8Array;
          }>) {
            const scene = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(row.content))));
            if (v === 5) pinSnapshotFiles(db, row.board, row.name, scene.elements);
            else
              db.query("UPDATE snapshots SET element_count=? WHERE board=? AND name=?").run(
                scene.elements.length,
                row.board,
                row.name,
              );
          }
        db.exec(`PRAGMA user_version = ${v + 1}`);
      })();
    }
    const instance = db.query("SELECT value FROM meta WHERE key = 'instance'").get() as { value: string } | null;
    if (!instance) db.query("INSERT INTO meta (key, value) VALUES ('instance', ?)").run(crypto.randomUUID());
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * Opens an existing store read-only for a CLI read: no migration, no meta write, nothing created. The running engine
 * owns upgrades, so a store at any other schema than this engine's is refused (SchemaTooNew / SchemaTooOld) rather
 * than read with the wrong column set or upgraded under an older daemon that would then refuse to start.
 */
export function openReadOnly(path: string, migrations: readonly string[] = MIGRATIONS): Database {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    const found = userVersion(db);
    if (found > migrations.length) throw new SchemaTooNew(path, found, migrations.length);
    if (found < migrations.length) throw new SchemaTooOld(path, found, migrations.length);
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** This store's random instance id (stable for the database's life). */
export const instanceId = (db: Database): string =>
  (db.query("SELECT value FROM meta WHERE key = 'instance'").get() as { value: string }).value;
