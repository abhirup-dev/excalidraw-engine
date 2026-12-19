// `excalidraw import --from <dir>`: the one-time move of v1 .excalidraw boards into the SQLite store
// (docs/IMPORT.md). The source directory is only read. links.sqlite (comments, share links) is not touched.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareElements } from "./board/editor-scene.ts";
import type { Config } from "./config.ts";
import { BlobStore } from "./core/blobs.ts";
import type { PrepareFn } from "./core/ingest.ts";
import { type CountCheck, importSavedBoard, type LegacyImport, verifyImport } from "./legacy/convert.ts";
import { openDatabase } from "./core/schema.ts";
import { SqliteStore } from "./core/store.ts";
import { isBoardId } from "./protocol/index.ts";
import { liveLockOwner, lockPath } from "./sidecar/lock.ts";
import { BoardSaver } from "./sidecar/save.ts";
import { withSeeds } from "./sidecar/seeds.ts";

export const IMPORT_USAGE =
  "Usage: excalidraw import --from <dir> [--board <id>] [--replace] [--dry-run] [--store <dir>] [--json]";

export interface ImportArgs {
  readonly from: string;
  readonly board?: string;
  readonly replace: boolean;
  readonly dryRun: boolean;
  /** Store directory (boards.db and blobs/); default config store_dir. */
  readonly store?: string;
  readonly json: boolean;
}

/** Parses the flags after `import` (`--board` is taken out earlier by the CLI's target()). */
export function parseImportArgs(args: readonly string[], board?: string): ImportArgs {
  let from: string | undefined;
  let store: string | undefined;
  let replace = false;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const value = () => {
      const v = args[++i];
      if (!v || v.startsWith("-")) throw Error(`${a} needs a value. ${IMPORT_USAGE}`);
      return v;
    };
    if (a === "--from") from = value();
    else if (a.startsWith("--from=")) from = a.slice(7);
    else if (a === "--store") store = value();
    else if (a.startsWith("--store=")) store = a.slice(8);
    else if (a === "--replace") replace = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--json") json = true;
    else throw Error(`Unexpected argument ${JSON.stringify(a)}. ${IMPORT_USAGE}`);
  }
  if (!from) throw Error(IMPORT_USAGE);
  if (board !== undefined && !isBoardId(board)) throw Error(`Invalid board id ${JSON.stringify(board)}`);
  return { from, replace, dryRun, json, ...(board ? { board } : {}), ...(store ? { store } : {}) };
}

export interface BoardReport extends Partial<LegacyImport> {
  readonly board: string;
  readonly expected?: number;
  readonly ok: boolean;
  /** Load failure, import failure or verification problems. */
  readonly errors: readonly string[];
}

export interface ImportReport {
  readonly from: string;
  readonly store: string;
  readonly dryRun: boolean;
  readonly boards: readonly BoardReport[];
  readonly ok: boolean;
}

const SUFFIX = ".excalidraw";

/** Board ids of the `<id>.excalidraw` files in `dir`, sorted. */
export function legacyBoards(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(SUFFIX))
    .map((e) => e.name.slice(0, -SUFFIX.length))
    .filter(isBoardId)
    .sort();
}

/** The live engine's conversion: stable seeds, then the SDK in the render worker. */
export const enginePrepare: PrepareFn = (raw) => prepareElements(withSeeds(raw));

/**
 * Imports every board (or `args.board`) from `args.from` into the store and verifies each one. Never writes to
 * the source directory. With `dryRun`, the import runs into a throwaway store instead.
 */
export async function runImport(
  args: ImportArgs,
  config: Pick<Config, "storeDir" | "boardsDir">,
  prepare: PrepareFn = enginePrepare,
): Promise<ImportReport> {
  const from = resolve(args.from);
  const storeDir = resolve(args.store ?? config.storeDir);
  if (!args.dryRun) {
    const owner = liveLockOwner(lockPath(storeDir));
    if (owner)
      throw Error(
        `The board engine is running (pid ${owner.pid}, port ${owner.port}) and owns ${storeDir}. ` +
          "Stop it first (excalidraw daemon stop), or import into another directory with --store <dir>.",
      );
  }
  const ids = args.board ? [args.board] : legacyBoards(from);
  const scratch = args.dryRun ? mkdtempSync(join(tmpdir(), "agent-boards-import-")) : undefined;
  const dir = scratch ?? storeDir;
  if (!scratch) mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(scratch ? ":memory:" : join(dir, "boards.db"));
  try {
    const store = new SqliteStore(db);
    const blobs = new BlobStore(db, join(dir, "blobs"));
    const saver = new BoardSaver(from);
    const boards: BoardReport[] = [];
    for (const board of ids) {
      let saved: ReturnType<BoardSaver["load"]>;
      try {
        saved = saver.load(board);
        if (!saved) throw Error(`No ${board}${SUFFIX} in ${from}`);
      } catch (e) {
        boards.push({ board, ok: false, errors: [(e as Error).message] });
        continue;
      }
      try {
        const result = await importSavedBoard({ store, blobs }, board, saved, prepare, { replace: args.replace });
        const check: CountCheck = await verifyImport(store, board, saved, prepare, blobs);
        boards.push({ ...result, expected: check.expected, ok: check.ok, errors: check.problems });
      } catch (e) {
        boards.push({ board, raw: saved.elements.length, ok: false, errors: [(e as Error).message] });
      }
    }
    return { from, store: storeDir, dryRun: args.dryRun, boards, ok: boards.every((b) => b.ok) };
  } finally {
    db.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

const cell = (v: unknown) => (v === undefined ? "-" : String(v));
const statusCell = (b: BoardReport): string => {
  if (b.ok) return cell(b.status);
  return b.status ? `${b.status} MISMATCH` : "FAILED";
};

/** A plain-text table and summary of an import report. */
export function formatReport(report: ImportReport, linksDb: string): string {
  const head = ["board", "raw", "expected", "imported", "blocks", "snapshots", "files", "status"];
  const rows = report.boards.map((b) => [
    b.board,
    cell(b.raw),
    cell(b.expected),
    cell(b.elements),
    cell(b.blocks),
    cell(b.snapshots),
    cell(b.files),
    statusCell(b),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)));
  const line = (r: string[]) =>
    r
      .map((c, i) => c.padEnd(widths[i] as number))
      .join("  ")
      .trimEnd();
  const out = [line(head), ...rows.map(line)];
  for (const b of report.boards) for (const e of b.errors.slice(0, 10)) out.push(`${b.board}: ${e}`);
  const count = (s: string) => report.boards.filter((b) => b.ok && b.status === s).length;
  const failed = report.boards.filter((b) => !b.ok).length;
  out.push(
    "",
    `${report.dryRun ? "Dry run (nothing written): " : ""}${report.boards.length} board(s) from ${report.from}: ` +
      `${count("imported")} imported, ${count("replaced")} replaced, ${count("skipped")} skipped, ${failed} failed.`,
    report.dryRun
      ? "Store untouched."
      : `Store: ${join(report.store, "boards.db")} (blobs in ${join(report.store, "blobs")}).`,
    `Source files were only read. Comments and share links stay in ${linksDb}; they are not imported.`,
  );
  return out.join("\n");
}
