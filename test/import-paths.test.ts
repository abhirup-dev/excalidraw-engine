import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../src/core/blobs.ts";
import { importScene } from "../src/core/import-file.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { MAX_OPS } from "../src/core/tx.ts";

const N = 2400;
function target() {
  const root = mkdtempSync(join(tmpdir(), "import-paths-"));
  const db = openDatabase(join(root, "boards.db"));
  return { root, db, store: new SqliteStore(db), blobs: new BlobStore(db, join(root, "blobs")) };
}

const elements = Array.from({ length: N }, (_, i) =>
  complete({ id: `r${i}`, type: "rectangle", x: (i % 60) * 30, y: Math.floor(i / 60) * 30, width: 20, height: 20 }, 1),
);
const ids = (store: SqliteStore, board: string) =>
  store
    .elements(board)
    .map((s) => s.element.id)
    .sort();
const expected = elements.map((e) => e.id).sort();

test("the scene is bigger than one transaction", () => {
  expect(N).toBeGreaterThan(MAX_OPS);
});

test("importScene chunks a 2,400-element scene into consecutive transactions", () => {
  const { root, db, store, blobs } = target();
  try {
    const acks = importScene(store, blobs, "big", { type: "excalidraw", elements });
    expect(acks.map((a) => a.rev)).toEqual([1, 2]);
    expect(ids(store, "big")).toEqual(expected);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
