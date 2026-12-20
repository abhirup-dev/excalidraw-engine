// The canonical board model shared by the engine and every client (docs/PLATFORM-PROPOSAL.md section 2.2).
// Shared schemas validate wire data in Bun and in the browser.
//
// A canonical element is a complete upstream Excalidraw element (pinned to @excalidraw/element 0.18.0-4ce8305),
// stored as received. The engine preserves every field it doesn't know, and element types it doesn't know.

import { z } from "zod";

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
export type CanonicalElement = Readonly<z.infer<typeof canonicalElementSchema>>;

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

const identity = z.string({ error: "expected a non-empty string" }).min(1, "expected a non-empty string");
const coordinate = z.number();
const nullableString = z.string().nullable();
const point = z.tuple([coordinate, coordinate], z.unknown());
const line = z.object({ points: z.array(point).min(2) });
const specific = new Map<string, z.ZodType>([
  [
    "text",
    z.object({
      text: z.string(),
      originalText: z.string(),
      fontSize: coordinate,
      fontFamily: coordinate,
      textAlign: z.string(),
      verticalAlign: z.string(),
      containerId: nullableString,
      lineHeight: coordinate,
    }),
  ],
  ["arrow", line],
  ["line", line],
  ["freedraw", z.object({ points: z.array(point) })],
  ["image", z.object({ fileId: nullableString, status: z.string() })],
]);

// Check known fields without copying arbitrary customData or interpreting future element types.
export const canonicalElementSchema = z
  .looseObject({
    id: identity,
    type: identity,
    x: coordinate,
    y: coordinate,
    width: coordinate,
    height: coordinate,
    angle: coordinate,
    strokeColor: z.string(),
    backgroundColor: z.string(),
    fillStyle: z.string(),
    strokeWidth: coordinate,
    strokeStyle: z.string(),
    roughness: coordinate,
    opacity: coordinate,
    groupIds: z.array(z.string()).readonly(),
    frameId: nullableString,
    index: nullableString,
    roundness: z.looseObject({ type: coordinate, value: coordinate.exactOptional() }).nullable(),
    seed: z.int(),
    version: z.int().positive(),
    versionNonce: z.int(),
    isDeleted: z.boolean(),
    boundElements: z
      .array(z.looseObject({ id: z.string(), type: z.string() }))
      .readonly()
      .nullable(),
    updated: coordinate,
    link: nullableString,
    locked: z.boolean(),
  })
  .superRefine((element, ctx) => {
    const fields = specific.get(element.type)?.safeParse(element);
    if (fields && !fields.success)
      for (const { path, message } of fields.error.issues) ctx.addIssue({ code: "custom", path, message });
    for (const key of SHORTHAND_FIELDS)
      if (key in element) ctx.addIssue({ code: "custom", path: [key], message: "agent shorthand is not canonical" });
    for (const key of SERVER_FIELDS)
      if (key in element)
        ctx.addIssue({ code: "custom", path: [key], message: "server metadata is not part of an element" });
  });

export function elementProblems(value: unknown): string[] {
  const result = canonicalElementSchema.safeParse(value);
  return result.success
    ? []
    : result.error.issues.map(({ path, message }) =>
        path.length ? String(path[0]) + ": " + message.replace(/^Invalid/, "invalid") : "not an object",
      );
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
