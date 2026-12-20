// Domain operations the two HTTP transports share: the v1 board routes (http.ts) and the v2 agent API
// (sidecar/agent-api.ts). Each one edits or reads a single Board, a live raw model inside a write or an isolated
// draft, and returns plain data. The caller owns the transport, the commit boundary, error bodies and attribution.
import { collectFiles } from "../core/media.ts";
import { compileMermaidBlock } from "./mermaid-block.ts";
import { render } from "./render.ts";
import { type Board, type BoardElement, BoardError, type DiagramBlock, isBlockId } from "./store.ts";
import { RenderError } from "./upstream/core/render/index.js";

type Body = Record<string, unknown>;

/** The object of a request body; empty or not an object is `{}`. Invalid JSON throws a SyntaxError. */
export function readBody(text: string): Body {
  if (!text) return {};
  const v = JSON.parse(text) as unknown;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Body) : {};
}

/** How a failed operation is reported: a rejected request keeps its status and message. */
export function failure(e: unknown): { status: number; message: string } {
  if (e instanceof BoardError || e instanceof RenderError) return { status: e.status, message: e.message };
  if (e instanceof SyntaxError) return { status: 400, message: `Invalid JSON: ${e.message}` };
  return { status: 500, message: e instanceof Error ? e.message : String(e) };
}

// --- diagram blocks --------------------------------------------------------------------------------------

export type BlockAction = "put" | "move" | "detach" | "remove";
/** What a block edit did: the block after a put or move (and what happened to it), or whether its elements stayed. */
export interface BlockEdit {
  block?: DiagramBlock | undefined;
  status?: "created" | "updated" | "moved" | "unchanged" | undefined;
  detached?: boolean | undefined;
}

/** A block ID as the routes accept one. */
export function blockId(value: string): string {
  if (!isBlockId(value)) throw new BoardError("Use a block ID of up to 64 letters, digits, hyphens or underscores");
  return value;
}

export function blockPosition(o: Body): { x: number; y: number } | undefined {
  if (o.x === undefined && o.y === undefined) return;
  if (typeof o.x !== "number" || typeof o.y !== "number" || !Number.isFinite(o.x) || !Number.isFinite(o.y))
    throw new BoardError("Block position needs finite x and y coordinates");
  return { x: o.x, y: o.y };
}

function defaultPosition(elements: readonly BoardElement[]): { x: number; y: number } {
  let right = 0;
  for (const el of elements) {
    const x = Number(el.x);
    right = Math.max(right, x, x + Number(el.width ?? 0));
    if (Array.isArray(el.points))
      for (const point of el.points)
        if (Array.isArray(point) && typeof point[0] === "number") right = Math.max(right, x + point[0]);
  }
  return { x: elements.length ? right + 80 : 0, y: 0 };
}

function translate(el: BoardElement, x: number, y: number): BoardElement {
  return { ...el, x: Number(el.x) + x, y: Number(el.y) + y };
}

/**
 * Edits diagram block `id` of `board`. `put` generates the block from Mermaid `source` (at `x`, `y` when given;
 * `expectedSource` refuses a put over source that changed since it was read), `move` translates it, `detach` drops
 * the block and keeps its elements, `remove` deletes both. The model changes only inside `apply` (a v1 write, which
 * keeps the returned undo step); a draft takes the default.
 */
export async function editBlock(
  board: Board,
  { action, id }: { action: BlockAction; id: string },
  o: Body,
  apply: (job: () => Promise<unknown>) => Promise<unknown> = (job) => job(),
): Promise<BlockEdit> {
  const position = blockPosition(o);
  const put = action === "put";
  if (o.expectedSource !== undefined && (!put || typeof o.expectedSource !== "string"))
    throw new BoardError("Expected source text is only supported for block put");
  const edit: BlockEdit = {};
  await apply(async () => {
    const before = put ? board.blocks.get(id) : board.block(id);
    if (o.expectedSource !== undefined && before?.source !== o.expectedSource)
      throw new BoardError(`Diagram block "${id}" source changed. Read it before retrying.`, 409);
    const detach = action === "detach";
    if (detach || action === "remove") {
      edit.detached = detach;
      return board.changeBlock(id, before, undefined, detach ? undefined : []);
    }
    const sameSource = put && before?.source === o.source;
    if (before && (action === "move" || sameSource)) {
      if (sameSource && (!position || (position.x === before.x && position.y === before.y))) {
        edit.status = "unchanged";
        edit.block = before;
        return;
      }
      if (!position) throw new BoardError("Move needs a block position");
      const moved = board
        .blockElements(before)
        .map((el) => translate(el, position.x - before.x, position.y - before.y));
      const next = { ...before, ...position };
      if (put) edit.status = "moved";
      edit.block = next;
      return board.changeBlock(id, before, next, moved);
    }
    if (typeof o.source !== "string") throw new BoardError("Expected Mermaid source text");
    edit.status = before ? "updated" : "created";
    const elements = await compileMermaidBlock(o.source, id);
    const { x, y } = position ?? before ?? defaultPosition(board.list());
    edit.block = { id, source: o.source, x, y, members: elements.map((el) => el.id) };
    return board.changeBlock(
      id,
      before,
      edit.block,
      elements.map((el) => translate(el, x, y)),
    );
  });
  return edit;
}

// --- snapshots -------------------------------------------------------------------------------------------

/** The named snapshots without their scenes: name, persisted element count and time. */
export function snapshotList(board: Board): { name: string; elementCount: number; createdAt: string }[] {
  return [...board.snapshots.values()].map((s) => ({
    name: s.name,
    elementCount: s.elementCount ?? s.elements.length,
    createdAt: s.createdAt,
  }));
}

// --- screenshots -----------------------------------------------------------------------------------------

/** A headless render: PNG (base64) or SVG. */
export interface Image {
  readonly format: "png" | "svg";
  readonly data: string;
  readonly renderer: "node";
  readonly width: number;
  readonly height: number;
  readonly warnings?: string[];
}

/** Headless only: there is no browser tab, so renderer "browser" is refused. Options the renderer does not get right are left at their defaults. */
export async function screenshot(elements: readonly BoardElement[], o: Body): Promise<Image> {
  if (o.format !== "png" && o.format !== "svg") throw new BoardError('format must be "png" or "svg"');
  if (o.renderer === "browser") throw new BoardError("renderer browser is not available: boards render headless");
  const pick = <T>(k: string, ok: (v: unknown) => boolean): Record<string, T> =>
    o[k] !== undefined && ok(o[k]) ? { [k]: o[k] as T } : {};
  const isNum = (v: unknown) => typeof v === "number";
  const isBool = (v: unknown) => typeof v === "boolean";
  const r = await render(
    elements,
    {
      format: o.format,
      ...pick<boolean>("background", isBool),
      ...pick<boolean>("dark", isBool),
      ...pick<boolean>("embedFonts", isBool),
      ...pick<number>("scale", isNum),
      ...pick<number>("padding", isNum),
      ...pick<string[]>("elementIds", Array.isArray),
      ...pick<string>("frameId", (v) => typeof v === "string"),
    },
    collectFiles(elements),
  );
  return {
    format: r.format,
    data: r.data,
    renderer: "node",
    width: r.width,
    height: r.height,
    ...(r.warnings.length ? { warnings: r.warnings } : {}),
  };
}
