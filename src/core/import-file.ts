// Loads a .excalidraw scene of canonical elements into the store atomically (docs/PLATFORM-PROPOSAL.md
// section 2.4: `board import` is the only way in). Canonical only: shorthand (`label`, `start`, `end`) and other
// non-canonical elements are refused, not converted. The legacy importer (shorthand conversion, herdrDraw blocks,
// snapshots) builds on this.
import { type CanonicalElement, elementProblems, isBoardId } from "../protocol/index.ts";
import type { BlobStore } from "./blobs.ts";
import { detachMedia } from "./media.ts";
import { importSceneEnvelopeSchema } from "./scene-schema.ts";
import type { Store } from "./store.ts";
import { type Ack, applyChunked, type Op, type TxOptions } from "./tx.ts";

/** Why an import was refused. Nothing was written. */
export class ImportError extends Error {
  override readonly name = "ImportError";
}

export interface ImportOptions extends Pick<TxOptions, "now" | "random"> {
  /** Tombstone the board's live elements in the same transaction instead of refusing a non-empty board. */
  readonly replace?: boolean;
  /** Recorded on the transaction; defaults to `{kind: "import"}`. */
  readonly actor?: { readonly kind: string; readonly name?: string };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Ids of the scene's elements that are not canonical (or repeat an id), each with its problems. */
function problemsOf(elements: readonly unknown[]): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const [i, el] of elements.entries()) {
    const id = isRecord(el) && typeof el.id === "string" && el.id ? el.id : `#${i}`;
    const problems = elementProblems(el);
    if (problems.length) bad.push(`${id}: ${problems.join("; ")}`);
    else if (seen.has(id)) bad.push(`${id}: duplicate id`);
    seen.add(id);
  }
  return bad;
}

/** The scene's live canonical elements and its `files`, or an ImportError naming every offending element. */
function readScene(scene: unknown): { live: CanonicalElement[]; files: unknown } {
  const envelope = importSceneEnvelopeSchema.safeParse(scene);
  if (!envelope.success) {
    if (envelope.error.issues[0]?.path[0] === "type" && isRecord(scene))
      throw new ImportError(`Not an Excalidraw scene: type is ${JSON.stringify(scene.type)}`);
    throw new ImportError("Not an Excalidraw scene: expected an `elements` array");
  }
  // Read from the original input so scene elements and files are not copied.
  const original = scene as { elements: unknown[]; files?: unknown };
  const bad = problemsOf(original.elements);
  if (bad.length) {
    const more = bad.length > 20 ? `\n  …and ${bad.length - 20} more` : "";
    throw new ImportError(`${plural(bad.length, "element")} not canonical:\n  ${bad.slice(0, 20).join("\n  ")}${more}`);
  }
  return { live: (original.elements as CanonicalElement[]).filter((e) => !e.isDeleted), files: original.files };
}

/**
 * Writes `scene.elements` to `board` as `create` ops (actor `{kind: "import"}`) in one store transaction, chunked
 * into store transactions of at most MAX_OPS ops (applyChunked), creating the board if needed. Returns their acks. Images move into the blob store (inline `customData.agentFile` or the scene's `files`).
 * Elements with `isDeleted: true` are skipped. Everything is validated first; any problem throws ImportError and
 * leaves the store as it was (image bytes already copied into the blob dir are left for blob gc).
 * `herdrDraw.blocks` are not imported yet.
 */
export function importScene(
  store: Store,
  blobs: BlobStore,
  board: string,
  scene: unknown,
  opts: ImportOptions = {},
): Ack[] {
  if (!isBoardId(board)) throw new ImportError(`Invalid board id ${JSON.stringify(board)}`);
  const { live, files } = readScene(scene);
  const now = opts.now ?? Date.now;
  const actor = opts.actor ?? { kind: "import" };

  return store.atomic(() => {
    if (!store.board(board)) store.createBoard(board, { now: now() });
    const existing = store.elements(board).map((s) => s.element.id);
    if (existing.length && !opts.replace)
      throw new ImportError(
        `Board ${board} already has ${plural(existing.length, "live element")}; pass replace to overwrite`,
      );
    const ops: Op[] = live.map((el) => ({ op: "create", element: detachMedia(el, blobs, board, { files }) }));
    if (existing.length) ops.unshift({ op: "delete", ids: existing });
    if (!ops.length) throw new ImportError("Nothing to import: the scene has no live elements");
    const id = `import-${crypto.randomUUID()}`;
    const { acks, nack } = applyChunked(store, board, { id, client: "import", actor }, ops, {
      now,
      ...(opts.random ? { random: opts.random } : {}),
    });
    if (nack) throw new ImportError(`Import refused (${nack.code}): ${nack.message}`);
    return acks;
  });
}
