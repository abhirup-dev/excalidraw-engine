// Legacy importer (docs/PLATFORM-PROPOSAL.md section 2.4, "Migration from today"): a board saved by the v1 engine
// (`BoardSaver` .excalidraw files: agent shorthand or editor elements, inline images, blocks, snapshots) becomes
// canonical elements in the store. The raw model goes through the same path the live engine uses (Board rules,
// then ingest with the SDK step), images move into blobs, and everything for one board commits atomically.
// The source files are only read; rollback is "keep using the old files" (docs/IMPORT.md).
import { Board, type BoardState, type Snapshot } from "../board/store.ts";
import {
  type CanonicalElement,
  type DiagramBlock,
  elementProblems,
  isBoardId,
  SHORTHAND_FIELDS,
} from "../protocol/index.ts";
import { BlobError, type BlobStore } from "../core/blobs.ts";
import { ingest, type PrepareFn, type Raw } from "../core/ingest.ts";
import { detachMedia, withoutAgentFile } from "../core/media.ts";
import type { Store } from "../core/store.ts";
import { type Actor, applyChunked, type Op } from "../core/tx.ts";

/** A board as the v1 engine saved it (`SavedBoard` from src/sidecar/save.ts, without depending on the sidecar). */
export interface LegacyBoard extends BoardState {
  readonly extras?: { readonly files?: object };
}

export type ImportStatus = "imported" | "skipped" | "replaced";

export interface LegacyImport {
  readonly board: string;
  /** Raw elements in the saved file. */
  readonly raw: number;
  /** Live canonical elements in the store after the import (or already there, when skipped). */
  readonly elements: number;
  readonly blocks: number;
  readonly snapshots: number;
  /** Image files the board references in the blob store. */
  readonly files: number;
  /** Image files whose inline data the blob store refused (corrupt, too big): imported without their bytes. */
  readonly dropped: readonly string[];
  readonly status: ImportStatus;
  /** Store revision after the import. */
  readonly rev: number;
}

export interface LegacyOptions {
  readonly report?: (dropped: { fileId: string; reason: string; file: unknown }[]) => void;
  /** Re-import a board that already has live elements: they are tombstoned in the same atomic import. */
  readonly replace?: boolean;
  readonly now?: () => number;
}

const ACTOR: Actor = { kind: "import" };
const CLIENT = "import";

type Media = { type?: unknown; fileId?: unknown; customData?: { agentFile?: { id?: unknown } } };

/** fileId -> inline attachment, from the raw elements and the scene's `files` (fallback for detachMedia). */
function filesOf(raw: Iterable<object>, files?: object): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(files ?? {}) };
  for (const el of raw) {
    const m = el as Media;
    const file = m.customData?.agentFile;
    if (m.type === "image" && typeof m.fileId === "string" && file && typeof file === "object") out[m.fileId] = file;
  }
  return out;
}

const byIndex = (a: CanonicalElement, b: CanonicalElement) =>
  Number((a.index ?? "") > (b.index ?? "")) - Number((a.index ?? "") < (b.index ?? ""));

/** The canonical elements a fresh ingest of `board`'s raw elements creates (no tombstones), in z-order. */
async function convertBoard(board: Board, prepare: PrepareFn, now: number): Promise<CanonicalElement[]> {
  const raw = new Map(board.elements) as Map<string, Raw>;
  if (!raw.size) return [];
  const { ops } = await ingest({ changed: raw.keys(), removed: [], raw, canonical: new Map(), now }, prepare);
  return ops
    .flatMap((o) => (o.op === "create" ? [o.element] : []))
    .filter((e) => !e.isDeleted)
    .sort(byIndex);
}

export interface ConvertOptions {
  /** Move inline images into this blob store, referenced from `board` (the boards row must exist). */
  readonly blobs?: BlobStore;
  readonly board?: string;
  /** A portable scene's `files`, for image elements without an inline attachment. */
  readonly files?: object;
  readonly now?: number;
}

/**
 * Raw elements (agent shorthand or complete editor elements) to live canonical elements, as a whole scene: Board
 * rules, then ingest against an empty canonical map. With `blobs` and `board`, images are detached into blobs and
 * `customData.agentFile` is dropped. Used for snapshots and reusable by the engine for any raw scene.
 */
export async function convertRawElements(
  raw: readonly object[],
  prepare: PrepareFn,
  opts: ConvertOptions = {},
): Promise<CanonicalElement[]> {
  const scratch = new Board(undefined, undefined, {
    elements: raw as BoardState["elements"],
    blocks: [],
    snapshots: [],
  });
  const elements = await convertBoard(scratch, prepare, opts.now ?? Date.now());
  const { blobs, board } = opts;
  if (!blobs || !board) return elements;
  const files = filesOf(raw, opts.files);
  return elements.map((e) => detachMedia(e, blobs, board, { files }));
}

/** Problems that would make an imported element unfit for the store (empty when fine). */
export function storedProblems(e: CanonicalElement): string[] {
  const problems = [...elementProblems(e)];
  for (const k of SHORTHAND_FIELDS)
    if (k in e && !problems.some((p) => p.startsWith(`${k}:`))) problems.push(`${k}: shorthand`);
  const custom = (e as Media).customData;
  if (custom && typeof custom === "object" && "agentFile" in custom)
    problems.push("customData.agentFile: inline image");
  return problems;
}

const createdAtOf = (snap: Snapshot, fallback: number): number => {
  const t = Date.parse(snap.createdAt);
  return Number.isFinite(t) ? t : fallback;
};

const fileCount = (blobs: BlobStore | undefined, board: string, elements: readonly CanonicalElement[]): number =>
  !blobs
    ? 0
    : new Set(
        elements.flatMap((e) => {
          const id = (e as Media).fileId;
          return e.type === "image" && typeof id === "string" && blobs.file(board, id) ? [id] : [];
        }),
      ).size;

/**
 * Imports one saved v1 board into the store: the one way legacy data goes in (`excalidraw import` and the engine's
 * first open of a board only the legacy folder has). All element, block and snapshot writes for the board happen
 * inside ONE `store.atomic`, chunked into transactions of at most MAX_OPS ops (applyChunked; actor
 * `{kind: "import"}`, client "import"), so a failure leaves the store as it was. A board that already has live
 * elements is `skipped` unless `replace`. Images move into `blobs`; one whose data the blob store refuses is imported
 * without it and listed in `dropped` (verifyImport then reports the missing file). Without `blobs` images stay inline.
 */
export async function importSavedBoard(
  target: { readonly store: Store; readonly blobs?: BlobStore | undefined },
  board: string,
  saved: LegacyBoard,
  prepare: PrepareFn,
  opts: LegacyOptions = {},
): Promise<LegacyImport> {
  if (!isBoardId(board)) throw new Error(`Invalid board id ${JSON.stringify(board)}`);
  const { store, blobs } = target;
  const now = opts.now ?? Date.now;
  const dropped = new Set<string>();
  const failures: { fileId: string; reason: string; file: unknown }[] = [];
  const detach = (e: CanonicalElement, files: Record<string, unknown>): CanonicalElement => {
    if (!blobs) return e;
    try {
      return detachMedia(e, blobs, board, { files });
    } catch (error) {
      if (!(error instanceof BlobError)) throw error;
      const fileId = String((e as Media).fileId);
      dropped.add(fileId);
      failures.push({ fileId, reason: error.message, file: files[fileId] });
      return withoutAgentFile(e);
    }
  };
  const summary = (status: ImportStatus): LegacyImport => {
    const live = store.elements(board).map((s) => s.element);
    return {
      board,
      raw: saved.elements.length,
      elements: live.length,
      blocks: store.blocks(board).length,
      snapshots: store.snapshots(board).length,
      files: fileCount(blobs, board, live),
      dropped: [...dropped],
      status,
      rev: store.board(board)?.rev ?? 0,
    };
  };

  const known = !!store.board(board);
  const existing = known ? store.elements(board).map((s) => s.element.id) : [];
  const empty = !saved.elements.length && !saved.blocks.length && !saved.snapshots.length;
  if (known && !opts.replace && (existing.length || empty)) return summary("skipped");

  // The SDK step is async: convert everything first, then write synchronously in one store transaction.
  const at = now();
  const elements = await convertBoard(new Board(undefined, undefined, saved), prepare, at);
  const snapshots: { snap: Snapshot; elements: CanonicalElement[] }[] = [];
  for (const snap of saved.snapshots)
    snapshots.push({ snap, elements: await convertRawElements(snap.elements, prepare, { now: at }) });

  const files = filesOf(saved.elements, saved.extras?.files);
  const random = `${board}-${crypto.randomUUID()}`;
  store.atomic(() => {
    if (!store.board(board)) store.createBoard(board, { now: at });
    // Recheck inside the write transaction: another writer may have filled the board meanwhile.
    const live = store.elements(board).map((s) => s.element.id);
    if (live.length && !opts.replace) throw new Error(`Board ${board} gained elements during the import`);
    const ops: Op[] = [];
    if (live.length) ops.push({ op: "delete", ids: live });
    for (const e of elements) ops.push({ op: "create", element: detach(e, files) });
    for (const block of saved.blocks) ops.push({ op: "block.put", block });
    const { nack } = applyChunked(store, board, { id: random, client: CLIENT, actor: ACTOR }, ops, { now });
    if (nack) throw new Error(`Import of ${board} refused (${nack.code}): ${nack.message}`);
    const rev = store.board(board)?.rev ?? 0;
    for (const { snap, elements: content } of snapshots) {
      const snapFiles = filesOf(snap.elements, saved.extras?.files);
      store.putSnapshot(board, {
        name: snap.name,
        rev,
        createdAt: createdAtOf(snap, at),
        elements: content.map((e) => detach(e, snapFiles)),
        blocks: (snap.blocks ?? []) as DiagramBlock[],
      });
    }
    opts.report?.(failures);
  });
  return summary(existing.length ? "replaced" : "imported");
}

const GEOMETRY = ["x", "y", "width", "height"] as const;

/**
 * Where the stored elements differ from the expectation in content, not just count: ids missing or extra, another
 * type, or geometry off by more than half a unit. At most 20 lines, then a count of the rest.
 */
function contentProblems(want: readonly Partial<CanonicalElement>[], live: readonly CanonicalElement[]): string[] {
  const stored = new Map(live.map((e) => [e.id, e]));
  const wanted = new Set(want.map((e) => e.id));
  const out: string[] = [];
  for (const w of want) {
    const e = typeof w.id === "string" ? stored.get(w.id) : undefined;
    if (!e) out.push(`${w.id}: missing from the store`);
    else if (e.type !== w.type) out.push(`${w.id}: type ${e.type}, expected ${w.type}`);
    else
      for (const k of GEOMETRY) {
        const a = e[k];
        const b = w[k];
        if (typeof b === "number" && (typeof a !== "number" || Math.abs(a - b) > 0.5))
          out.push(`${w.id}: ${k} ${a}, expected ${b}`);
      }
  }
  for (const e of live) if (!wanted.has(e.id)) out.push(`${e.id}: in the store but not expected`);
  return out.length > 20 ? [...out.slice(0, 20), `…and ${out.length - 20} more content differences`] : out;
}

export interface CountCheck {
  readonly board: string;
  /** Live elements a whole-scene SDK conversion of the raw elements gives: what the v1 viewer showed. */
  readonly expected: number;
  /** Live canonical elements in the store. */
  readonly imported: number;
  /** Stored elements (live and in snapshots) that are not canonical, carry shorthand or inline images, or name an
   *  image file the blob store doesn't have (e.g. an SVG, which the store can't hold). */
  readonly problems: readonly string[];
  readonly ok: boolean;
}

/**
 * Verifies an imported board against an independent expectation: the non-deleted elements of a whole-scene
 * `prepare` of the saved raw elements. Also checks every stored element (live and in snapshots), and with `blobs`
 * that every image's file is in the blob store.
 */
export async function verifyImport(
  store: Store,
  board: string,
  saved: LegacyBoard,
  prepare: PrepareFn,
  blobs?: BlobStore,
): Promise<CountCheck> {
  const prepared = saved.elements.length
    ? ((await prepare(saved.elements as readonly Raw[])) as readonly Partial<CanonicalElement>[])
    : [];
  const want = prepared.filter((e) => e.isDeleted !== true);
  const expected = want.length;
  const live = store.elements(board).map((s) => s.element);
  const problems: string[] = [];
  const check = (where: string, e: CanonicalElement) => {
    for (const p of storedProblems(e)) problems.push(`${where}${e.id}: ${p}`);
    const fileId = (e as Media).fileId;
    if (blobs && e.type === "image" && typeof fileId === "string" && fileId && !blobs.file(board, fileId))
      problems.push(`${where}${e.id}: image file ${fileId} is not in the blob store`);
  };
  for (const e of live) check("", e);
  problems.push(...contentProblems(want, live));
  for (const snap of store.snapshots(board)) for (const e of snap.elements) check(`snapshot ${snap.name}: `, e);
  if (live.length !== expected) problems.unshift(`expected ${expected} live elements, store has ${live.length}`);
  return { board, expected, imported: live.length, problems, ok: problems.length === 0 };
}
