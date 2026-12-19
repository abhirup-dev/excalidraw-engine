import { MAX_BLOCK_SOURCE } from "../protocol/blocks.ts";
// One board's elements and snapshots, in memory. Ported from mcp-excalidraw-server 2.1.2's server.ts (MIT,
// see LICENSE): the same element rules (shorthand kept as stored, arrow start/end resolved to edge points,
// bound arrows rerouted when a shape moves, text/originalText kept in sync), minus the HTTP and the globals.
// Pure: no IO, so it is unit-tested. `onChange` fires after every mutation.

import { CREATABLE_TYPES, type DiagramBlock, isBlockId } from "../protocol/index.ts";
import { layerOrder } from "./order.ts";
import { labelFit, MAX_FIT_WIDTH } from "./overflow.ts";

/** An element as the board stores it: agent shorthand (label/start/end) or a full Excalidraw element. */
export type BoardElement = Record<string, unknown> & { id: string; type: string };

export interface Snapshot {
  readonly elementCount?: number;
  readonly name: string;
  readonly elements: BoardElement[];
  readonly blocks?: readonly DiagramBlock[];
  readonly createdAt: string;
}

export type { DiagramBlock } from "../protocol/index.ts";

export interface BoardState {
  readonly elements: readonly BoardElement[];
  readonly blocks: readonly DiagramBlock[];
  readonly snapshots: readonly Snapshot[];
}

export interface SavedState {
  readonly elements: ReadonlyMap<string, BoardElement>;
  readonly blocks: ReadonlyMap<string, DiagramBlock>;
  readonly snapshots: ReadonlyMap<string, Snapshot>;
}

export interface BoardChange {
  undo(): void;
  redo(): void;
}

export { isBlockId };

export function readBlocks(value: unknown): DiagramBlock[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BoardError("Expected a diagram block array");
  const ids = new Set<string>();
  const members = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new BoardError("Invalid diagram block");
    const { id, source, x, y, members: own } = entry as Partial<DiagramBlock>;
    if (
      !isBlockId(id) ||
      ids.has(id) ||
      typeof source !== "string" ||
      !source.trim() ||
      source.length > MAX_BLOCK_SOURCE ||
      typeof x !== "number" ||
      !Number.isFinite(x) ||
      typeof y !== "number" ||
      !Number.isFinite(y) ||
      !Array.isArray(own) ||
      !own.length
    )
      throw new BoardError("Invalid or duplicate diagram block");
    ids.add(id);
    for (const member of own) {
      if (typeof member !== "string" || !member.startsWith(`${id}:`) || members.has(member))
        throw new BoardError(`Invalid or duplicate member of diagram block "${id}"`);
      members.add(member);
    }
    return { id, source, x, y, members: [...own] };
  });
}

/** A rejected request; `status` is the HTTP status the REST layer answers with. */
export class BoardError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

const TYPES: ReadonlySet<string> = new Set(CREATABLE_TYPES);
const GEOMETRY = ["x", "y", "width", "height"];
const BR = /<\s*b\s*r\s*\/?\s*>/i;

export const generateId = (): string => Date.now().toString(36) + Math.random().toString(36).substring(2);

/** Excalidraw's numeric font ids for the names agents use. */
export function normalizeFontFamily(f: unknown): number | undefined {
  if (typeof f === "number") return f;
  if (typeof f !== "string") return undefined;
  const map: Record<string, number> = {
    virgil: 1,
    hand: 1,
    handwritten: 1,
    helvetica: 2,
    sans: 2,
    "sans-serif": 2,
    cascadia: 3,
    mono: 3,
    monospace: 3,
    excalifont: 5,
    nunito: 6,
    lilita: 7,
    "lilita one": 7,
    "comic shanns": 8,
    comic: 8,
  };
  return map[f.toLowerCase()] ?? ({ 1: 1, 2: 2, 3: 3, 5: 5, 6: 6, 7: 7, 8: 8 } as Record<string, number>)[f];
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const ref = (v: unknown): string | undefined =>
  v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : undefined;
function arrowTarget(el: BoardElement, end: "start" | "end"): string | undefined {
  const binding = el[`${end}Binding`] as { elementId?: unknown } | null | undefined;
  return ref(el[end]) ?? (typeof binding?.elementId === "string" ? binding.elementId : undefined);
}
const now = () => new Date().toISOString();
const isLinear = (e: { type: string }) => e.type === "arrow" || e.type === "line";
const has = (o: object, k: string) => Object.hasOwn(o, k);

/** Validates what the upstream zod schema checked that matters: a known type, numeric coordinates. */
function check(body: Record<string, unknown>, creating: boolean): void {
  if (creating || body.type !== undefined) {
    if (typeof body.type !== "string" || !TYPES.has(body.type))
      throw new BoardError(`Invalid element type: ${String(body.type)}`);
  }
  for (const k of GEOMETRY) {
    const v = body[k];
    const required = creating && (k === "x" || k === "y");
    if ((v === undefined && required) || (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))))
      throw new BoardError(`${k}: Expected number, received ${v === undefined ? "undefined" : typeof v}`);
  }
  if (body.id !== undefined && typeof body.id !== "string") throw new BoardError("id: Expected string");
}

/** Validate the entire saved scene before exposing a writable board. Preserve its raw element fields. */
function readSavedElements(value: unknown): BoardElement[] {
  if (!Array.isArray(value)) throw new BoardError("Expected saved elements");
  const seen = new Set<string>();
  return value.map((element: unknown) => {
    if (!element || typeof element !== "object" || Array.isArray(element))
      throw new BoardError("Expected a saved element object");
    const el = element as BoardElement;
    if (typeof el.id !== "string" || !el.id || seen.has(el.id))
      throw new BoardError("Invalid or duplicate saved element ID");
    if (typeof el.type !== "string" || !el.type) throw new BoardError("Invalid saved element type");
    if (!Number.isFinite(el.x) || !Number.isFinite(el.y)) throw new BoardError("Invalid saved element position");
    for (const size of [el.width, el.height]) {
      if (size != null && !Number.isFinite(size)) throw new BoardError("Invalid saved element size");
    }
    seen.add(el.id);
    return el;
  });
}

export function readBoardState(elements: unknown, blocks: unknown, snapshots: unknown): BoardState {
  if (snapshots !== undefined && !Array.isArray(snapshots)) throw new BoardError("Expected saved snapshots");
  const names = new Set<string>();
  return {
    elements: readSavedElements(elements),
    blocks: readBlocks(blocks),
    snapshots: (snapshots ?? []).map((entry: unknown) => {
      if (!entry || typeof entry !== "object") throw new BoardError("Expected a saved snapshot object");
      const snap = entry as Partial<Snapshot>;
      const { name, createdAt } = snap;
      if (typeof name !== "string" || !name || names.has(name) || typeof createdAt !== "string")
        throw new BoardError("Invalid or duplicate saved snapshot");
      names.add(name);
      const snapBlocks = readBlocks(snap.blocks);
      return {
        name,
        createdAt,
        elements: readSavedElements(snap.elements),
        ...(snapBlocks.length ? { blocks: snapBlocks } : {}),
      };
    }),
  };
}

const normalizeLineBreaks = (t: string) => t.replace(/<\s*b\s*r\s*\/?\s*>/gi, "\n").replace(/\n{3,}/g, "\n\n");

/** Where the ray from `el`'s centre toward (tx, ty) leaves its outline. */
function edgePoint(el: BoardElement, tx: number, ty: number): { x: number; y: number } {
  const hw = num(el.width) / 2;
  const hh = num(el.height) / 2;
  const cx = num(el.x) + hw;
  const cy = num(el.y) + hh;
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy + hh };
  if (el.type === "diamond") {
    const s = Math.abs(dx) / hw + Math.abs(dy) / hh;
    const scale = s > 0 ? 1 / s : 1;
    return { x: cx + dx * scale, y: cy + dy * scale };
  }
  const angle = Math.atan2(dy, dx);
  if (el.type === "ellipse") return { x: cx + hw * Math.cos(angle), y: cy + hh * Math.sin(angle) };
  const tan = Math.tan(angle);
  if (Math.abs(tan * hw) <= hh) {
    const sx = dx >= 0 ? 1 : -1;
    return { x: cx + sx * hw, y: cy + sx * hw * tan };
  }
  const sy = dy >= 0 ? 1 : -1;
  return { x: cx + (sy * hh) / tan, y: cy + sy * hh };
}

const center = (e: BoardElement) => ({ x: num(e.x) + num(e.width) / 2, y: num(e.y) + num(e.height) / 2 });

type RoutePoint = { x: number; y: number };

/**
 * A relabelled box grows to show its new label unwrapped, top-left fixed, never shrinking: what agents saw when a box
 * created without a size was re-sized by the SDK. Not for locked or framed boxes, or past MAX_FIT_WIDTH (the label
 * wraps and the overflow warning says so). True when the box grew.
 */
function growToFit(el: BoardElement): boolean {
  if (el.locked === true || (typeof el.frameId === "string" && el.frameId)) return false;
  if (typeof el.width !== "number" || typeof el.height !== "number") return false;
  const fit = labelFit(el);
  if (!fit || fit.width > MAX_FIT_WIDTH) return false;
  const width = Math.max(el.width, fit.width);
  const height = Math.max(el.height, fit.height);
  if (width === el.width && height === el.height) return false;
  el.width = width;
  el.height = height;
  return true;
}

/** Keep locked interior segments attached to the same world waypoints after endpoint doglegs are inserted. */
function fixedSegments(segments: unknown[], before: RoutePoint[], after: RoutePoint[], local: number[][]): object[] {
  return segments.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const segment = value as { index?: number };
    const previous = segment.index;
    if (previous === undefined || !Number.isInteger(previous)) return [];
    const to = before[previous];
    const from = before[previous - 1];
    const index = to ? after.indexOf(to) : -1;
    if (!from || index < 1 || after[index - 1] !== from) return [];
    return [{ ...segment, index, start: local[index - 1], end: local[index] }];
  });
}

/** Points an arrow with start/end refs from edge to edge (8 px gap). Keeps start/end: the SDK binds from them. */
function routeArrow(el: BoardElement, lookup: (id: string) => BoardElement | undefined): void {
  const startId = arrowTarget(el, "start");
  const endId = arrowTarget(el, "end");
  if (!startId && !endId) return;
  const s = startId ? lookup(startId) : undefined;
  const e = endId ? lookup(endId) : undefined;
  const points = Array.isArray(el.points)
    ? (el.points as number[][]).map((p) => ({ x: num(el.x) + num(p[0]), y: num(el.y) + num(p[1]) }))
    : [];
  const interior = points.slice(1, -1);
  const sc = s ? center(s) : (points[0] ?? { x: num(el.x), y: num(el.y) });
  const ec = e ? center(e) : (points.at(-1) ?? { x: num(el.x) + 100, y: num(el.y) });
  const anchor = (
    shape: BoardElement | undefined,
    fallback: { x: number; y: number },
    target: { x: number; y: number },
    horizontal?: boolean,
  ) => {
    if (!shape) return fallback;
    const c = center(shape);
    const toward = horizontal === undefined ? target : horizontal ? { x: target.x, y: c.y } : { x: c.x, y: target.y };
    const edge = edgePoint(shape, toward.x, toward.y);
    const distance = Math.hypot(toward.x - c.x, toward.y - c.y) || 1;
    return {
      x: horizontal === false ? c.x : edge.x + ((toward.x - c.x) / distance) * 8,
      y: horizontal === true ? c.y : edge.y + ((toward.y - c.y) / distance) * 8,
    };
  };
  const firstHorizontal =
    points.length > 1 ? points[0]?.y === points[1]?.y : Math.abs(ec.x - sc.x) >= Math.abs(ec.y - sc.y);
  const lastHorizontal = points.length > 1 ? points.at(-1)?.y === points.at(-2)?.y : firstHorizontal;
  const start = anchor(s, sc, interior[0] ?? ec, el.elbowed ? firstHorizontal : undefined);
  const end = anchor(e, ec, interior.at(-1) ?? sc, el.elbowed ? lastHorizontal : undefined);
  const route = [start, ...interior, end];
  if (el.elbowed) {
    // Add endpoint doglegs rather than moving caller-supplied interior waypoints.
    if (!interior.length) {
      if (firstHorizontal)
        route.splice(1, 0, { x: (start.x + end.x) / 2, y: start.y }, { x: (start.x + end.x) / 2, y: end.y });
      else route.splice(1, 0, { x: start.x, y: (start.y + end.y) / 2 }, { x: end.x, y: (start.y + end.y) / 2 });
    } else {
      const first = interior[0]!;
      const last = interior.at(-1)!;
      if (start.x !== first.x && start.y !== first.y)
        route.splice(1, 0, firstHorizontal ? { x: first.x, y: start.y } : { x: start.x, y: first.y });
      if (end.x !== last.x && end.y !== last.y)
        route.splice(route.length - 1, 0, lastHorizontal ? { x: last.x, y: end.y } : { x: end.x, y: last.y });
    }
  }
  el.x = start.x;
  el.y = start.y;
  const local = route.map((p) => [p.x - start.x, p.y - start.y]);
  if (Array.isArray(el.fixedSegments)) el.fixedSegments = fixedSegments(el.fixedSegments, points, route, local);
  el.points = local;
  if (el.width !== undefined || el.height !== undefined) {
    el.width = Math.max(...route.map((p) => p.x)) - Math.min(...route.map((p) => p.x));
    el.height = Math.max(...route.map((p) => p.y)) - Math.min(...route.map((p) => p.y));
  }
}

function reconnectArrow(
  el: BoardElement,
  members: ReadonlySet<string>,
  next: ReadonlyMap<string, BoardElement>,
): BoardElement | undefined {
  const arrow = { ...el, updatedAt: now(), version: num(el.version) + 1 };
  let touched = false;
  for (const end of ["start", "end"] as const) {
    const id = arrowTarget(el, end);
    if (!id || !members.has(id)) continue;
    touched = true;
    if (!next.has(id)) Object.assign(arrow, { [end]: null, [`${end}Binding`]: null });
  }
  if (!touched) return;
  routeArrow(arrow, (target) => next.get(target));
  return arrow;
}

interface HistorySlot {
  readonly before?: string;
  readonly elements: readonly BoardElement[];
}

/** Record only replaced elements and their insertion anchors, avoiding a copy of a large board per undo step. */
function historySlots(ordered: ReadonlyMap<string, BoardElement>, touched: ReadonlySet<string>): HistorySlot[] {
  const slots: HistorySlot[] = [];
  let elements: BoardElement[] = [];
  for (const [id, el] of ordered) {
    if (touched.has(id)) elements.push(el);
    else if (elements.length) {
      slots.push({ before: id, elements });
      elements = [];
    }
  }
  if (elements.length) slots.push({ elements });
  return slots;
}

export class Board {
  readonly elements = new Map<string, BoardElement>();
  readonly snapshots = new Map<string, Snapshot>();
  readonly blocks = new Map<string, DiagramBlock>();

  constructor(
    private readonly onChange: () => void = () => {},
    private readonly onSnapshot: () => void = () => {},
    state?: BoardState,
    /** False outside a write: a board that projects a store refuses edits that would not be committed. */
    private readonly canWrite: () => boolean = () => true,
  ) {
    if (state) this.load(state);
  }

  /** Replaces everything with `state` (elements in layer order). No onChange. */
  load(state: BoardState): void {
    this.setElements(layerOrder(state.elements));
    this.blocks.clear();
    for (const block of state.blocks) this.blocks.set(block.id, block);
    this.snapshots.clear();
    for (const snap of state.snapshots) this.snapshots.set(snap.name, snap);
  }

  list(): BoardElement[] {
    return [...this.elements.values()];
  }

  private writable(): void {
    if (!this.canWrite()) throw new BoardError("The board model changed outside a write", 409);
  }

  /** The current state, for `restore` (element and block objects are shared, never mutated in place). */
  save(): SavedState {
    return { elements: new Map(this.elements), blocks: new Map(this.blocks), snapshots: new Map(this.snapshots) };
  }

  /** Puts back a state from `save` (a write that failed to commit). No onChange. */
  restore(saved: SavedState): void {
    this.setElements(saved.elements.values());
    this.blocks.clear();
    for (const [id, b] of saved.blocks) this.blocks.set(id, b);
    this.snapshots.clear();
    for (const [name, snap] of saved.snapshots) this.snapshots.set(name, snap);
  }

  get(id: string): BoardElement {
    const el = this.elements.get(id);
    if (!el) throw new BoardError(`Element with ID ${id} not found`, 404);
    return el;
  }

  create(body: Record<string, unknown>, restoreMember = false): BoardElement {
    this.writable();
    const el = this.fresh(body);
    this.assertNew([el], false, restoreMember);
    if (isLinear(el) && (el.start || el.end || !Array.isArray(el.points)))
      routeArrow(el, (id) => this.elements.get(id));
    this.elements.set(el.id, el);
    this.syncOrder();
    this.onChange();
    return this.get(el.id);
  }

  /** Creates many at once; `replace` swaps the whole scene, validated before anything is dropped. */
  batch(bodies: unknown, replace = false, blockData?: unknown): BoardElement[] {
    this.writable();
    if (!Array.isArray(bodies)) throw new BoardError("Expected an array of elements");
    const created = bodies.map((b) => this.fresh(b as Record<string, unknown>));
    this.assertNew(created, replace);
    const blocks = readBlocks(blockData);
    for (const block of blocks) {
      if (!replace && this.blocks.has(block.id)) throw new BoardError(`Diagram block "${block.id}" already exists`);
      if (!replace && block.members.some((id) => this.elements.has(id)))
        throw new BoardError(`Diagram block "${block.id}" would claim an existing element`);
    }
    const byId = new Map(created.map((e) => [e.id, e]));
    for (const el of created)
      if (isLinear(el) && (el.start || el.end))
        routeArrow(el, (id) => byId.get(id) ?? (replace ? undefined : this.elements.get(id)));
    if (replace) {
      this.elements.clear();
      this.blocks.clear();
    }
    for (const el of created) this.elements.set(el.id, el);
    for (const block of blocks) this.blocks.set(block.id, block);
    this.syncOrder();
    this.onChange();
    return created.map(({ id }) => this.get(id));
  }

  update(id: string, body: Record<string, unknown>, editorRoutes?: ReadonlySet<string>): BoardElement {
    this.writable();
    check(body, false);
    const old = this.get(id);
    const el: BoardElement = {
      ...old,
      ...body,
      id,
      type: typeof body.type === "string" ? body.type : old.type,
      fontFamily: body.fontFamily !== undefined ? normalizeFontFamily(body.fontFamily) : old.fontFamily,
      updatedAt: now(),
      version: Math.max(num(old.version) + 1, Number.isSafeInteger(body.version) ? Number(body.version) : 1),
      ...(old.updated !== undefined && body.updated === undefined ? { updated: Date.now() } : {}),
    };
    if (isLinear(el)) {
      if (body.points === undefined) el.points = old.points;
      for (const end of ["start", "end"] as const) {
        const binding = `${end}Binding`;
        // A new endpoint must replace the other representation from an imported scene.
        if (has(body, end) && !has(body, binding)) el[binding] = null;
        if (has(body, binding) && !has(body, end)) el[end] = null;
      }
      const shorthandChanged = has(body, "start") || has(body, "end");
      const bindingChanged = has(body, "startBinding") || has(body, "endBinding");
      const shorthandRoute = Boolean(el.start || el.end) && !editorRoutes?.has(id);
      if (
        shorthandChanged ||
        shorthandRoute ||
        (bindingChanged && !Array.isArray(body.points) && !editorRoutes?.has(id))
      )
        routeArrow(el, (id) => this.elements.get(id));
    }
    if (el.type === "text" && has(body, "text") && !has(body, "originalText")) syncOriginalText(el, old, body);
    const grown = has(body, "label") && !has(body, "width") && !has(body, "height") && growToFit(el);
    this.elements.set(id, el);
    if (el.index !== old.index) this.syncOrder();
    if (!isLinear(el) && (grown || GEOMETRY.some((k) => has(body, k) && body[k] !== old[k])))
      this.rerouteArrowsOf(id, editorRoutes);
    this.onChange();
    return this.get(id);
  }

  remove(id: string): void {
    this.writable();
    this.get(id);
    this.elements.delete(id);
    this.onChange();
  }

  clear(): number {
    this.writable();
    const count = this.elements.size;
    this.elements.clear();
    this.blocks.clear();
    this.onChange();
    return count;
  }

  /** Type, bounding box (x_min..y_max on the element's x/y) and exact-match string filters. */
  search(query: URLSearchParams): BoardElement[] {
    const bound = (k: string, d: number) => (query.has(k) ? Number(query.get(k)) : d);
    const [x0, x1] = [bound("x_min", -Infinity), bound("x_max", Infinity)];
    const [y0, y1] = [bound("y_min", -Infinity), bound("y_max", Infinity)];
    const type = query.get("type");
    const exact = [...query].filter(([k]) => !["type", "x_min", "x_max", "y_min", "y_max"].includes(k));
    return this.list().filter(
      (e) =>
        (!type || e.type === type) &&
        num(e.x) >= x0 &&
        num(e.x) <= x1 &&
        num(e.y) >= y0 &&
        num(e.y) <= y1 &&
        exact.every(([k, v]) => e[k] === v),
    );
  }

  saveSnapshot(name: unknown): Snapshot {
    this.writable();
    if (!name || typeof name !== "string") throw new BoardError("Snapshot name is required");
    const snap = {
      name,
      elements: structuredClone(this.list()),
      ...(this.blocks.size ? { blocks: structuredClone([...this.blocks.values()]) } : {}),
      createdAt: now(),
    };
    this.snapshots.set(name, snap);
    this.onSnapshot();
    return snap;
  }

  snapshot(name: string): Snapshot {
    const snap = this.snapshots.get(name);
    if (!snap) throw new BoardError(`Snapshot "${name}" not found`, 404);
    return snap;
  }

  block(id: string): DiagramBlock {
    const block = this.blocks.get(id);
    if (!block) throw new BoardError(`Diagram block "${id}" not found`, 404);
    return block;
  }

  /** Export can expand labels into separate elements. Include those in the parent's block. */
  blockElements(block: DiagramBlock): BoardElement[] {
    const members = new Set(block.members);
    return this.list().filter(
      (el) =>
        members.has(el.id) || (el.type === "text" && typeof el.containerId === "string" && members.has(el.containerId)),
    );
  }

  /** Replace one block, keeping the rest of the board and committing source and geometry together. */
  changeBlock(
    id: string,
    before: DiagramBlock | undefined,
    after: DiagramBlock | undefined,
    generated?: readonly BoardElement[],
  ): BoardChange {
    this.writable();
    if (this.blocks.get(id) !== before) throw new BoardError(`Diagram block "${id}" changed. Retry the command.`, 409);

    const nextElements = generated
      ? new Map(layerOrder([...this.withBlockElements(before, generated).values()]).map((el) => [el.id, el]))
      : new Map(this.elements);
    const touched = new Set(
      [...new Set([...this.elements.keys(), ...nextElements.keys()])].filter(
        (key) => this.elements.get(key) !== nextElements.get(key),
      ),
    );
    const previous = historySlots(this.elements, touched);
    const next = historySlots(nextElements, touched);
    const setBlock = (block: DiagramBlock | undefined) => {
      if (block) this.blocks.set(id, block);
      else this.blocks.delete(id);
    };
    this.setElements(nextElements.values());
    setBlock(after);
    this.onChange();

    const restore = (wanted: readonly HistorySlot[], block: DiagramBlock | undefined) => {
      this.writable();
      // Restore only this step's changes. Preserve elements edited elsewhere since the step was recorded.
      const merged = new Map([...this.elements].filter(([key]) => !touched.has(key)));
      const insertions = new Map<string | undefined, BoardElement[]>();
      for (const slot of wanted) {
        const anchor = slot.before && merged.has(slot.before) ? slot.before : undefined;
        const additions = insertions.get(anchor) ?? [];
        additions.push(...slot.elements);
        insertions.set(anchor, additions);
      }
      const ordered = [...merged].flatMap(([key, el]) => [...(insertions.get(key) ?? []), el]);
      ordered.push(...(insertions.get(undefined) ?? []));
      this.setElements(layerOrder(ordered));
      setBlock(block);
      this.onChange();
    };
    return {
      undo: () => restore(previous, before),
      redo: () => restore(next, after),
    };
  }

  private withBlockElements(before: DiagramBlock | undefined, elements: readonly BoardElement[]) {
    const oldMembers = new Set(before?.members);
    if (before) for (const el of this.blockElements(before)) oldMembers.add(el.id);
    const generated = new Map<string, BoardElement>();
    for (const input of elements) {
      const el = this.fresh({ ...input, index: undefined });
      if (generated.has(el.id) || (this.elements.has(el.id) && !oldMembers.has(el.id)))
        throw new BoardError(`Diagram block element "${el.id}" conflicts with another element`);
      generated.set(el.id, el);
    }
    for (const el of generated.values()) {
      const label = el.label as { text?: string } | undefined;
      const key = `${el.id}-label`;
      if (label?.text && (generated.has(key) || (this.elements.has(key) && !oldMembers.has(key))))
        throw new BoardError(`Diagram block label "${key}" conflicts with another element`);
    }

    const nextElements = new Map<string, BoardElement>();
    let inserted = false;
    for (const [key, el] of this.elements) {
      if (!oldMembers.has(key)) {
        nextElements.set(key, el);
      } else if (!inserted) {
        for (const [id, value] of generated) nextElements.set(id, value);
        inserted = true;
      }
    }
    if (!inserted) for (const [id, el] of generated) nextElements.set(id, el);
    for (const [key, el] of nextElements) {
      if (generated.has(key) || !isLinear(el)) continue;
      const arrow = reconnectArrow(el, oldMembers, nextElements);
      if (arrow) nextElements.set(key, arrow);
    }
    return nextElements;
  }

  /**
   * Takes elements and blocks committed elsewhere (complete elements from a v2 transaction) as they are: no
   * shorthand rules, no rerouting, no onChange. `removed` ids are dropped; a null block is deleted.
   */
  adopt(
    elements: readonly BoardElement[],
    removed: readonly string[],
    blocks: readonly { id: string; block: DiagramBlock | null }[] = [],
  ): void {
    for (const id of removed) this.elements.delete(id);
    for (const el of elements) this.elements.set(el.id, el);
    for (const { id, block } of blocks) {
      if (block) this.blocks.set(id, block);
      else this.blocks.delete(id);
    }
    this.syncOrder();
  }

  /** Records a snapshot taken elsewhere (the store's) without onSnapshot. */
  adoptSnapshot(snap: Snapshot): void {
    this.snapshots.set(snap.name, snap);
  }

  private syncOrder(): void {
    this.setElements(layerOrder(this.list()));
  }

  private setElements(elements: Iterable<BoardElement>): void {
    this.elements.clear();
    for (const element of elements) this.elements.set(element.id, element);
  }

  /** Create refuses an id the board already has. A replace may reuse ids; a repeated id in one batch may not. */
  private assertNew(els: BoardElement[], replace: boolean, restoreMember = false): void {
    const seen = new Set<string>();
    const reserved = new Set(
      replace || restoreMember ? [] : [...this.blocks.values()].flatMap((block) => block.members),
    );
    for (const el of els) {
      if (seen.has(el.id) || (!replace && (this.elements.has(el.id) || reserved.has(el.id))))
        throw new BoardError(`id ${el.id} exists; use update`);
      seen.add(el.id);
    }
  }

  private fresh(body: Record<string, unknown>): BoardElement {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new BoardError("Expected an element object");
    check(body, true);
    const t = now();
    return {
      ...body,
      id: typeof body.id === "string" && body.id ? body.id : generateId(),
      type: body.type as string,
      fontFamily: normalizeFontFamily(body.fontFamily),
      createdAt: t,
      updatedAt: t,
      version: Number.isSafeInteger(body.version) && Number(body.version) > 0 ? body.version : 1,
    };
  }

  /** Bindings resolve at creation only, so a moved shape drags the arrows that name it along. */
  private rerouteArrowsOf(id: string, editorRoutes?: ReadonlySet<string>): void {
    for (const el of this.elements.values()) {
      if (
        !isLinear(el) ||
        editorRoutes?.has(el.id) ||
        (arrowTarget(el, "start") !== id && arrowTarget(el, "end") !== id)
      )
        continue;
      const arrow = { ...el, updatedAt: now(), version: num(el.version) + 1 }; // a copy: snapshots stay as taken
      routeArrow(arrow, (x) => this.elements.get(x));
      this.elements.set(arrow.id, arrow);
    }
  }
}

/** Keeps a text element's source text in step with REST text edits (stale originalText re-wraps wrongly). */
function syncOriginalText(el: BoardElement, old: BoardElement, body: Record<string, unknown>): void {
  const incoming = typeof body.text === "string" ? body.text : "";
  const oldText = typeof old.text === "string" ? old.text : "";
  const oldOriginal = typeof old.originalText === "string" ? old.originalText : "";
  const normalizedOriginal = normalizeLineBreaks(oldOriginal);
  if (BR.test(oldOriginal) && incoming === normalizeLineBreaks(oldText) && normalizedOriginal) {
    el.text = normalizedOriginal;
    el.originalText = normalizedOriginal;
  } else el.originalText = incoming;
}
