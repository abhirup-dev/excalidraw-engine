import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  instanceId,
  MIGRATIONS,
  openDatabase,
  openReadOnly,
  SCHEMA_VERSION,
  SchemaTooNew,
  SchemaTooOld,
  userVersion,
} from "../src/core/schema.ts";

const dir = mkdtempSync(join(tmpdir(), "schema-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const tables = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    (t) => t.name,
  );

test("a fresh database gets every table, the latest schema, WAL and an instance id", () => {
  const path = join(dir, "fresh.db");
  const db = openDatabase(path);
  expect(userVersion(db)).toBe(SCHEMA_VERSION);
  expect(tables(db)).toEqual(
    [
      "blobs",
      "blocks",
      "boards",
      "clients",
      "elements",
      "files",
      "grants",
      "messages",
      "meta",
      "noop_receipts",
      "snapshots",
      "snapshot_files",
      "threads",
      "tx",
    ].sort(),
  );
  expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
  const id = instanceId(db);
  db.close();
  const again = openDatabase(path);
  expect(instanceId(again)).toBe(id);
  again.close();
});

test("an older database is upgraded by the pending migrations only, keeping its data", () => {
  const path = join(dir, "upgrade.db");
  const v1 = openDatabase(path, MIGRATIONS.slice(0, 1));
  v1.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES ('b', 'e1', 1, 1, 9)").run();
  v1.close();
  const next = [...MIGRATIONS.slice(0, 1), "ALTER TABLE boards ADD COLUMN color TEXT NOT NULL DEFAULT 'blue';"];
  const db = openDatabase(path, next);
  expect(userVersion(db)).toBe(2);
  expect(db.query("SELECT id, epoch, color FROM boards").get()).toEqual({ id: "b", epoch: "e1", color: "blue" });
  db.close();
});

test("a failing migration rolls back and leaves the schema number unchanged", () => {
  const path = join(dir, "broken.db");
  openDatabase(path, MIGRATIONS.slice(0, 1)).close();
  expect(() =>
    openDatabase(path, [...MIGRATIONS.slice(0, 1), "CREATE TABLE ok (x); SELECT * FROM missing_table;"]),
  ).toThrow();
  const db = new Database(path);
  expect(userVersion(db)).toBe(1);
  expect(tables(db)).not.toContain("ok");
  db.close();
});

test("a database from a newer engine is refused with a clear error and not modified", () => {
  const path = join(dir, "newer.db");
  const raw = new Database(path, { create: true });
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 3}`);
  raw.close();
  let error: unknown;
  try {
    openDatabase(path);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(SchemaTooNew);
  expect(String(error)).toContain(`schema ${SCHEMA_VERSION + 3}`);
  expect(String(error)).toContain(`up to ${SCHEMA_VERSION}`);
  const check = new Database(path);
  expect(userVersion(check)).toBe(SCHEMA_VERSION + 3);
  expect(tables(check)).toEqual([]);
  check.close();
});

test("migration 2 adds the resume horizon to existing boards", () => {
  const path = join(dir, "v1-to-v2.db");
  const v1 = openDatabase(path, MIGRATIONS.slice(0, 1));
  v1.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES ('b', 'e1', 1, 1, 9)").run();
  v1.close();
  const db = openDatabase(path);
  expect(userVersion(db)).toBe(SCHEMA_VERSION);
  expect(db.query("SELECT gc_rev FROM boards WHERE id = 'b'").get()).toEqual({ gc_rev: 0 });
  db.close();
});

test("openReadOnly reads a current store without writing; another schema is refused, never migrated", () => {
  const path = join(dir, "readonly.db");
  const db = openDatabase(path);
  db.query("INSERT INTO boards (id, epoch, created_at, updated_at, gc_horizon_ms) VALUES ('b', 'e', 1, 1, 1)").run();
  const instance = instanceId(db);
  db.close();
  const ro = openReadOnly(path);
  expect(ro.query("SELECT id FROM boards").all()).toEqual([{ id: "b" }]);
  expect(instanceId(ro)).toBe(instance);
  expect(() => ro.query("DELETE FROM boards").run()).toThrow(/readonly/);
  ro.close();

  const old = join(dir, "readonly-old.db");
  openDatabase(old, MIGRATIONS.slice(0, 1)).close();
  expect(() => openReadOnly(old)).toThrow(SchemaTooOld);
  const check = new Database(old, { readonly: true });
  expect(userVersion(check)).toBe(1);
  check.close();
  expect(() => openReadOnly(old, MIGRATIONS.slice(0, 1)).close()).not.toThrow();
  expect(() => openReadOnly(path, MIGRATIONS.slice(0, 1))).toThrow(SchemaTooNew);
  expect(() => openReadOnly(join(dir, "missing.db"))).toThrow();
});

test("schema 6 pins the file mapping available to older snapshots at upgrade", async () => {
  const path = join(dir, "snapshot-v5.db");
  const db = openDatabase(path, MIGRATIONS.slice(0, 5));
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  new SqliteStore(db).createBoard("b", { now: 1 });
  const blobs = new BlobStore(db, join(dir, "old-blobs"));
  const blob = blobs.put(new Uint8Array([1, 2]), "image/png");
  blobs.attach("b", "image", blob.hash);
  const data = Bun.gzipSync(
    new TextEncoder().encode(JSON.stringify({ elements: [{ type: "image", fileId: "image" }], blocks: [] })),
  );
  db.query("INSERT INTO snapshots VALUES('b','before',1,1,?)").run(data);
  db.close();
  const upgraded = openDatabase(path);
  try {
    expect(new BlobStore(upgraded, join(dir, "old-blobs")).snapshotFile("b", "before", "image")?.hash).toBe(blob.hash);
  } finally {
    upgraded.close();
  }
});
