// One import path for legacy data (eng-2xt.3.25): a scene too big for one transaction (2,400 elements, MAX_OPS is
// 2,000) goes in whole through every entry point: `excalidraw import` (runImport), importSavedBoard, the engine's
// first open of a board only the legacy folder has, and importScene. Each commits atomically in chunks.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { importScene } from "../src/core/import-file.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { MAX_OPS } from "../src/core/tx.ts";
import { runImport } from "../src/legacy-import.ts";
import { importSavedBoard, type LegacyBoard } from "../src/legacy/convert.ts";
import { Registry } from "../src/sidecar/boards.ts";
import type { BoardSaver } from "../src/sidecar/save.ts";

const N = 2400;
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function target() {
  const root = mkdtempSync(join(tmpdir(), "import-paths-"));
  roots.push(root);
  const db = openDatabase(join(root, "boards.db"));
  return { root, db, store: new SqliteStore(db), blobs: new BlobStore(db, join(root, "blobs")) };
}

const elements = Array.from({ length: N }, (_, i) =>
  complete({ id: `r${i}`, type: "rectangle", x: (i % 60) * 30, y: Math.floor(i / 60) * 30, width: 20, height: 20 }, 1),
);
const saved: LegacyBoard = { elements: elements as never, blocks: [], snapshots: [], extras: {} };
const prepare = (raw: readonly object[]) => prepareElements(raw as never);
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
  const { store, blobs } = target();
  const acks = importScene(store, blobs, "big", { type: "excalidraw", elements });
  expect(acks.map((a) => a.rev)).toEqual([1, 2]);
  expect(ids(store, "big")).toEqual(expected);
});

test("importSavedBoard imports a 2,400-element board", async () => {
  const { store, blobs } = target();
  const out = await importSavedBoard({ store, blobs }, "big", saved, prepare);
  expect(out).toMatchObject({ status: "imported", elements: N, rev: 2, dropped: [] });
  expect(ids(store, "big")).toEqual(expected);
});

test("excalidraw import (runImport) imports and verifies a 2,400-element board", async () => {
  const root = mkdtempSync(join(tmpdir(), "import-paths-"));
  roots.push(root);
  const from = join(root, "boards");
  mkdirSync(from);
  writeFileSync(join(from, "big.excalidraw"), JSON.stringify({ type: "excalidraw", version: 2, elements }));
  const storeDir = join(root, "store");
  const report = await runImport(
    { from, replace: false, dryRun: false, json: false, store: storeDir },
    { storeDir, boardsDir: from },
  );
  expect(report.boards[0]).toMatchObject({ board: "big", ok: true, status: "imported", expected: N, elements: N });
});

test("the engine's first open of a legacy-only board imports all 2,400 elements atomically", async () => {
  const { store, blobs } = target();
  const saver = { load: (id: string) => (id === "big" ? saved : undefined), list: () => [] } as unknown as BoardSaver;
  const logs: string[] = [];
  const reg = new Registry(prepare, (m) => logs.push(m), undefined, saver, undefined, { store, blobs });
  expect(await reg.open("big")).toBe(true);
  expect(ids(store, "big")).toEqual(expected);
  expect(store.board("big")?.rev).toBe(2);
  expect(reg.board("big").elements.size).toBe(N);
  expect(logs.some((l) => l.includes("imported from the legacy boards folder: 2400 elements"))).toBe(true);
  // A v1 write after the import changes one element: nothing is derived again.
  await reg.write("big", (b) => b.update("r0", { x: 999 }), { client: "t", actor: { kind: "agent" } });
  expect(store.board("big")?.rev).toBe(3);
  expect(store.element("big", "r0")?.element.x).toBe(999);
});

test("repair isolates a malformed element and leaves the legacy file untouched", async () => {
  const { root, db } = target();
  db.close();
  const from = join(root, "old");
  mkdirSync(from);
  const bad = { ...elements[1], x: "broken" };
  const file = join(from, "demo.excalidraw");
  const original = JSON.stringify({ type: "excalidraw", version: 2, elements: [elements[0], bad] });
  writeFileSync(file, original);
  const { parseImportArgs } = await import("../src/legacy-import.ts");
  const config = { boardsDir: from, storeDir: root };
  const report = await runImport(parseImportArgs(["--repair", "demo"]), config);
  expect(report.boards[0]).toMatchObject({ ok: true, rejected: 1, elements: 1 });
  expect(await Bun.file(file).text()).toBe(original);
  expect(await Bun.file(join(root, "rejected", "demo.json")).json()).toMatchObject({
    rejected: [{ element: bad, reason: expect.stringContaining("position") }],
  });
  const reopened = openDatabase(join(root, "boards.db"));
  try {
    const store = new SqliteStore(reopened);
    expect(ids(store, "demo")).toEqual(["r0"]);
    const reg = new Registry(prepare, undefined, undefined, undefined, undefined, { store });
    await reg.write("demo", (b) => b.update("r0", { x: 777 }), { client: "test", actor: { kind: "agent" } });
    expect(store.element("demo", "r0")?.element.x).toBe(777);
  } finally {
    reopened.close();
  }
});
