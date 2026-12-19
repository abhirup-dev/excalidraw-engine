// The canonical board model shared by the engine and every client (docs/PLATFORM-PROPOSAL.md section 2.2).
// Dependency-free on purpose: it runs in Bun, browsers and Herdr's mod runtime.
//
// A canonical element is a complete upstream Excalidraw element (pinned to @excalidraw/element 0.18.0-4ce8305),
// stored as received. The engine preserves every field it doesn't know, and element types it doesn't know.

/** Every Excalidraw element type the engine knows. The one list: other modules import it (grep-tested). */
export const ELEMENT_TYPES = [
  "rectangle",
  "ellipse",
  "diamond",
  "arrow",
  "line",
  "freedraw",
  "text",
  "image",
  "frame",
  "magicframe",
  "embeddable",
  "iframe",
  "selection",
] as const;
export type ElementType = (typeof ELEMENT_TYPES)[number];

/** Types an agent may create through the engine (shorthand or complete). `selection` is editor-only. */
export const CREATABLE_TYPES: readonly string[] = [...ELEMENT_TYPES.filter((t) => t !== "selection"), "stickynote"];

/** Types Herdr's native canvas draws. Others round-trip untouched and render as a placeholder there. */
export const DRAWN_TYPES: readonly ElementType[] = [
  "rectangle",
  "ellipse",
  "diamond",
  "arrow",
  "line",
  "freedraw",
  "image",
  "frame",
  "text",
];

const KNOWN: ReadonlySet<string> = new Set(ELEMENT_TYPES);
export const isKnownType = (type: string): type is ElementType => KNOWN.has(type);
export const isLinearType = (type: string): boolean => type === "arrow" || type === "line";

/** A complete Excalidraw element: base fields typed, type-specific and unknown fields carried as-is. */
export interface CanonicalElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly strokeColor: string;
  readonly backgroundColor: string;
  readonly fillStyle: string;
  readonly strokeWidth: number;
  readonly strokeStyle: string;
  readonly roughness: number;
  readonly opacity: number;
  readonly groupIds: readonly string[];
  readonly frameId: string | null;
  /** Fractional order key (z-order). */
  readonly index: string | null;
  readonly roundness: { readonly type: number; readonly value?: number } | null;
  readonly seed: number;
  /** Clock: +1 (at least) on every change, including deletes and engine-derived changes. */
  readonly version: number;
  /** Changes whenever `version` does; breaks ties between equal versions. */
  readonly versionNonce: number;
  readonly isDeleted: boolean;
  readonly boundElements: readonly { readonly id: string; readonly type: string }[] | null;
  readonly updated: number;
  readonly link: string | null;
  readonly locked: boolean;
  readonly [field: string]: unknown;
}

/** An element's clock: the pair upstream collaboration reconciles on. */
export interface Clock {
  readonly version: number;
  readonly nonce: number;
}

export const clockOf = (e: Pick<CanonicalElement, "version" | "versionNonce">): Clock => ({
  version: e.version,
  nonce: e.versionNonce,
});

export const sameClock = (a: Clock, b: Clock): boolean => a.version === b.version && a.nonce === b.nonce;

/**
 * Upstream's reconcile order: the higher version wins; on equal versions the lower nonce wins. Returns true when
 * `a` should replace `b`.
 */
export function supersedes(a: Clock, b: Clock): boolean {
  return a.version > b.version || (a.version === b.version && a.nonce < b.nonce);
}

/** A fresh 31-bit nonce. `random` is injectable for deterministic tests. */
export const newNonce = (random: () => number = Math.random): number => Math.floor(random() * 2 ** 31) || 1;

/**
 * The clock after a change: version above both the element's and `floor` (e.g. a client's clock), new nonce.
 * Every engine change, including deletes and derived updates, goes through this.
 */
export function bumpClock(current: Clock, floor?: Clock, random?: () => number): Clock {
  const version = Math.max(current.version, floor?.version ?? 0) + 1;
  let nonce = newNonce(random);
  if (nonce === current.nonce) nonce = (nonce % (2 ** 31 - 1)) + 1;
  return { version, nonce };
}

/**
 * Fields the engine derives and editors never send (section 2.2): the position and size of text bound to a
 * container, which WebKit and the headless renderer measure differently. The engine computes them for agent input
 * only; an editor's value is kept as sent.
 */
export const DERIVED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  boundText: ["x", "y", "width", "height"],
};

/** The derived fields of `e` (empty unless it is text bound to a container). */
export function derivedFields(e: { readonly type: string; readonly containerId?: unknown }): readonly string[] {
  return e.type === "text" && typeof e.containerId === "string" && e.containerId
    ? (DERIVED_FIELDS.boundText as readonly string[])
    : [];
}

/** Server bookkeeping that must never be stored inside an element (kept beside it). */
export const SERVER_FIELDS: readonly string[] = ["changedRev", "changedBy", "paints", "createdAt", "updatedAt"];

/** Agent shorthand that must never reach the store (ingest expands it). */
export const SHORTHAND_FIELDS: readonly string[] = ["label", "start", "end"];

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const int = (v: unknown): v is number => Number.isSafeInteger(v);
const str = (v: unknown): v is string => typeof v === "string";
const strOrNull = (v: unknown) => v === null || typeof v === "string";
const point = (p: unknown) => Array.isArray(p) && p.length >= 2 && finite(p[0]) && finite(p[1]);

const BASE: readonly [string, (v: unknown) => boolean][] = [
  ["x", finite],
  ["y", finite],
  ["width", finite],
  ["height", finite],
  ["angle", finite],
  ["strokeColor", str],
  ["backgroundColor", str],
  ["fillStyle", str],
  ["strokeWidth", finite],
  ["strokeStyle", str],
  ["roughness", finite],
  ["opacity", finite],
  ["groupIds", (v) => Array.isArray(v) && v.every(str)],
  ["frameId", strOrNull],
  ["index", strOrNull],
  ["roundness", (v) => v === null || (typeof v === "object" && finite((v as { type?: unknown }).type))],
  ["seed", int],
  ["version", (v) => int(v) && (v as number) >= 1],
  ["versionNonce", int],
  ["isDeleted", (v) => typeof v === "boolean"],
  [
    "boundElements",
    (v) =>
      v === null ||
      (Array.isArray(v) &&
        v.every(
          (b) => b && typeof b === "object" && str((b as { id?: unknown }).id) && str((b as { type?: unknown }).type),
        )),
  ],
  ["updated", finite],
  ["link", strOrNull],
  ["locked", (v) => typeof v === "boolean"],
];

const BY_TYPE: Readonly<Record<string, readonly [string, (v: unknown) => boolean][]>> = {
  text: [
    ["text", str],
    ["originalText", str],
    ["fontSize", finite],
    ["fontFamily", finite],
    ["textAlign", str],
    ["verticalAlign", str],
    ["containerId", strOrNull],
    ["lineHeight", finite],
  ],
  arrow: [["points", (v) => Array.isArray(v) && v.length >= 2 && v.every(point)]],
  line: [["points", (v) => Array.isArray(v) && v.length >= 2 && v.every(point)]],
  freedraw: [["points", (v) => Array.isArray(v) && v.every(point)]],
  image: [
    ["fileId", strOrNull],
    ["status", str],
  ],
};

/**
 * Problems that keep `value` from being a canonical element (empty when it is one). Unknown types are accepted with
 * base fields only, so they round-trip. Shorthand and server fields are rejected.
 */
export function elementProblems(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["not an object"];
  const e = value as Record<string, unknown>;
  const problems: string[] = [];
  if (!str(e.id) || !e.id) problems.push("id: expected a non-empty string");
  if (!str(e.type) || !e.type) problems.push("type: expected a non-empty string");
  for (const [k, ok] of [...BASE, ...(BY_TYPE[e.type as string] ?? [])])
    if (!ok(e[k])) problems.push(`${k}: invalid (${JSON.stringify(e[k]) ?? "missing"})`);
  for (const k of SHORTHAND_FIELDS) if (k in e) problems.push(`${k}: agent shorthand is not canonical`);
  for (const k of SERVER_FIELDS) if (k in e) problems.push(`${k}: server metadata is not part of an element`);
  return problems;
}

export const isCanonicalElement = (value: unknown): value is CanonicalElement => elementProblems(value).length === 0;

/** Throws with every problem listed. */
export function assertCanonicalElement(value: unknown): asserts value is CanonicalElement {
  const problems = elementProblems(value);
  if (problems.length) {
    const id = (value as { id?: unknown } | null)?.id;
    throw new TypeError(`Invalid element${typeof id === "string" ? ` "${id}"` : ""}: ${problems.join("; ")}`);
  }
}

/** Board ids are path-safe: they appear in URLs as /b/<id>. */
export const isBoardId = (id: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id);

/** One board's identity and listing metadata. */
export interface BoardMeta {
  readonly id: string;
  /** Random id of this board history; changes on restore or reset, so old revisions no longer apply. */
  readonly epoch: string;
  /** +1 per committed transaction, persisted, never reused within an epoch. */
  readonly rev: number;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived: boolean;
}

/** Default tombstone garbage-collection horizon (decision D9): 30 days. */
export const GC_HORIZON_MS = 30 * 24 * 3600 * 1000;
