// A board in the canonical store as a .excalidraw file (docs/PLATFORM-PROPOSAL.md section 2.4, "Export mirror").
// One way only: `excalidraw export` and the export mirror write these; `importScene` (import-file.ts) is the way in.
import type { Database } from "bun:sqlite";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DiagramBlock } from "../protocol/index.ts";
import type { BlobStore } from "./blobs.ts";
import { filesOf } from "./media.ts";
import { decodePersistedBlock } from "./store-schema.ts";
import { SqliteStore, type Store } from "./store.ts";

/** A board as a .excalidraw file, as excalidraw.com opens it; `herdrDraw.blocks` carries Mermaid blocks. */
export interface SceneFile {
  readonly type: "excalidraw";
  readonly version: 2;
  readonly source: string;
  readonly elements: readonly object[];
  readonly files?: object;
  readonly appState: object;
  readonly herdrDraw?: { readonly blocks: readonly DiagramBlock[] };
}

/** Thrown when the board is not in the store. */
export class NoSuchBoard extends Error {
  override readonly name = "NoSuchBoard";
  constructor(readonly board: string) {
    super(`No board ${JSON.stringify(board)} in the store`);
  }
}

/** The board's live Mermaid blocks (`herdrDraw.blocks`), from the blocks table. */
export function blocksOf(db: Database, board: string): DiagramBlock[] {
  const rows = db
    .query("SELECT id, source, x, y, members FROM blocks WHERE board = ? AND deleted = 0 ORDER BY id")
    .all(board) as { id: string; source: string; x: number; y: number; members: string }[];
  return rows.map((r) => decodePersistedBlock({ ...r, members: JSON.parse(r.members) }));
}

/**
 * The board as a portable .excalidraw scene: live elements in stored (fractional index) order, exactly as stored,
 * images as a top-level `files` dictionary, and Mermaid blocks under `herdrDraw.blocks` when there are any.
 * Throws NoSuchBoard when the board is not in the store.
 */
export function exportBoard(store: Store, blobs: BlobStore, board: string): SceneFile {
  if (!store.board(board)) throw new NoSuchBoard(board);
  const elements = store.elements(board).map((s) => s.element);
  const blocks = store instanceof SqliteStore ? blocksOf(store.db, board) : [];
  return {
    type: "excalidraw",
    version: 2,
    source: "agent-boards",
    elements,
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    files: filesOf(elements, blobs, board),
    ...(blocks.length ? { herdrDraw: { blocks } } : {}),
  };
}

/** The file text for a scene (pretty-printed, so the mirror diffs well under git). */
export const sceneText = (scene: SceneFile): string => `${JSON.stringify(scene, null, 2)}\n`;

/**
 * Writes `scene` to `path` atomically: a temp file in the same directory, fsynced, then renamed over the target.
 * A reader sees the old file or the new one, never a partial one. The file is mode 0600; parent dirs are created.
 */
export function writeExport(path: string, scene: SceneFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(path)}.tmp-${crypto.randomUUID()}`);
  try {
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, sceneText(scene));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
  // Persist the rename itself; best effort (not every platform lets a directory be fsynced).
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {}
}
