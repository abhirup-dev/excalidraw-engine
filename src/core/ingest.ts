// Ingest (docs/PLATFORM-PROPOSAL.md section 2.2): turns changes to the raw model (agent shorthand such as `label`,
// `start`/`end`, missing sizes, or complete editor elements) into transaction ops on complete canonical elements.
//
// Only what changed is prepared, plus its dependents: the bound text of a changed container (re-laid out), the
// container of a changed bound text, and the shapes a changed arrow binds to (so the SDK can compute the binding).
// The SDK sees a subset of the board, so two things are never taken from its output:
// - z-order: an element keeps the raw model's `index` (or its stored one); a new label goes right after its container;
// - `boundElements`: recomputed here from the whole scene, because the SDK drops entries it can't see.
// After ingest nothing in the store carries shorthand.
import { syncInvalidIndices } from "@excalidraw/element";
import { type CanonicalElement, isLinearType, newNonce, SERVER_FIELDS, SHORTHAND_FIELDS } from "../protocol/index.ts";
import type { Op } from "./tx.ts";

/** An element of the raw model: agent shorthand or a complete element. */
export type Raw = Readonly<Record<string, unknown>> & { readonly id: string };

/** The SDK step: raw elements (in z-order) to complete elements, generated labels included. */
export type PrepareFn = (raw: readonly Raw[]) => Promise<readonly object[]>;

export interface IngestInput {
  /** Ids whose raw element was created or changed. */
  readonly changed: Iterable<string>;
  /** Ids no longer in the raw model. */
  readonly removed: Iterable<string>;
  /** The whole raw model after the change. */
  readonly raw: ReadonlyMap<string, Raw>;
  /** The live canonical elements before the change (no tombstones). */
  readonly canonical: ReadonlyMap<string, CanonicalElement>;
  readonly now?: number;
  readonly random?: () => number;
}

export interface Ingested {
  /** Ops for one transaction; empty when nothing canonical changed. */
  readonly ops: Op[];
  /** How many elements went through the SDK (derivation cost; a whole-scene convert would be the board size). */
  readonly prepared: number;
}

/** Presentation-only or bookkeeping fields that never belong in a stored element. */
const DROP = new Set<string>([
  ...SERVER_FIELDS,
  ...SHORTHAND_FIELDS,
  "syncedAt",
  "syncTimestamp",
  "source",
  "cacheKey",
]);
/** Fields a set never carries: identity and the clock are the tx engine's job. */
const NOT_DIFFED = new Set(["id", "type", "version", "versionNonce", "updated", "isDeleted"]);

const fnv1a = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
};
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const int = (v: unknown): v is number => Number.isSafeInteger(v);
const str = (v: unknown): v is string => typeof v === "string";
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** A key strictly between `a` and `b` (either may be null for an open end), as the SDK would assign. */
export function indexBetween(a: string | null, b: string | null): string {
  const keys = [
    ...(a ? [{ id: "a", index: a, version: 0 }] : []),
    { id: "x", index: null, version: 0 },
    ...(b ? [{ id: "b", index: b, version: 0 }] : []),
  ];
  const repaired = syncInvalidIndices(keys as unknown as Parameters<typeof syncInvalidIndices>[0]);
  return repaired[a ? 1 : 0]?.index as string;
}

/** Fills what a canonical element needs and drops what it must not carry. Values already present are kept. */
export function complete(input: Readonly<Record<string, unknown>>, now: number): CanonicalElement {
  const e: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (!DROP.has(k) && v !== undefined) e[k] = v;
  const id = String(e.id);
  const type = String(e.type);
  const fill = (k: string, ok: (v: unknown) => boolean, value: unknown) => {
    if (!ok(e[k])) e[k] = value;
  };
  fill("x", finite, 0);
  fill("y", finite, 0);
  fill("width", finite, 0);
  fill("height", finite, 0);
  fill("angle", finite, 0);
  fill("strokeColor", str, "#1e1e1e");
  fill("backgroundColor", str, "transparent");
  fill("fillStyle", str, "solid");
  fill("strokeWidth", finite, 2);
  fill("strokeStyle", str, "solid");
  fill("roughness", finite, 1);
  fill("opacity", finite, 100);
  fill("groupIds", (v) => Array.isArray(v) && v.every(str), []);
  fill("frameId", (v) => v === null || str(v), null);
  fill("index", (v) => v === null || str(v), null);
  fill("roundness", (v) => v === null || (typeof v === "object" && finite((v as { type?: unknown }).type)), null);
  fill("seed", int, (fnv1a(`${id}:seed`) % 2147483646) + 1);
  fill("version", (v) => int(v) && v >= 1, 1);
  fill("versionNonce", int, (fnv1a(`${id}:nonce`) % 2147483646) + 1);
  fill("isDeleted", (v) => typeof v === "boolean", false);
  fill("boundElements", (v) => v === null || Array.isArray(v), null);
  fill("updated", finite, now);
  fill("link", (v) => v === null || str(v), null);
  fill("locked", (v) => typeof v === "boolean", false);
  if (type === "text") {
    fill("text", str, "");
    fill("originalText", str, e.text);
    fill("fontSize", finite, 20);
    fill("fontFamily", finite, 5);
    fill("textAlign", str, "left");
    fill("verticalAlign", str, "top");
    fill("containerId", (v) => v === null || str(v), null);
    fill("lineHeight", finite, 1.25);
  }
  if (isLinearType(type))
    fill("points", (v) => Array.isArray(v) && v.length >= 2, [
      [0, 0],
      [e.width as number, e.height as number],
    ]);
  if (type === "freedraw") fill("points", Array.isArray, []);
  if (type === "image") {
    fill("fileId", (v) => v === null || str(v), null);
    fill("status", str, "pending");
  }
  return e as CanonicalElement;
}

const containerOf = (e: Readonly<Record<string, unknown>> | undefined): string | undefined =>
  e?.type === "text" && str(e.containerId) && e.containerId ? e.containerId : undefined;

/** Ids an arrow points at, from shorthand refs and from bindings. */
function targetsOf(e: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!e || !isLinearType(String(e.type))) return [];
  const ids: string[] = [];
  for (const end of ["start", "end"]) {
    const ref = (e[end] as { id?: unknown } | null | undefined)?.id;
    const bound = (e[`${end}Binding`] as { elementId?: unknown } | null | undefined)?.elementId;
    for (const id of [ref, bound]) if (str(id) && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const bindingTarget = (e: Readonly<Record<string, unknown>>, end: "start" | "end"): string | undefined => {
  const id = (e[`${end}Binding`] as { elementId?: unknown } | null | undefined)?.elementId;
  return str(id) && id ? id : undefined;
};

const validIndex = (v: unknown): string | null => (str(v) && /^[A-Za-z][0-9A-Za-z]*$/.test(v) ? v : null);

/** Changes to the raw model -> ops on canonical elements. Pure apart from the injected SDK step. */
const hasLabelShorthand = (e: Raw | undefined): boolean => {
  const label = e?.label as { text?: unknown } | undefined;
  return !!label && typeof label === "object" && typeof label.text === "string";
};

export async function ingest(input: IngestInput, prepare: PrepareFn): Promise<Ingested> {
  const now = input.now ?? Date.now();
  const { raw, canonical } = input;
  const removed = new Set([...input.removed].filter((id) => !raw.has(id)));
  const changed = new Set([...input.changed].filter((id) => raw.has(id)));
  if (!changed.size && !removed.size) return { ops: [], prepared: 0 };

  // Bound text by container, from both models (a raw editor label is a separate text element).
  const texts = new Map<string, Set<string>>();
  const noteText = (e: Readonly<Record<string, unknown>> & { id: string }) => {
    const c = containerOf(e);
    if (c) texts.set(c, (texts.get(c) ?? new Set()).add(e.id));
  };
  for (const e of canonical.values()) noteText(e);
  for (const e of raw.values()) noteText(e);

  // What the SDK sees, and which of its outputs we take whole.
  const inputs = new Map<string, Raw>();
  const whole = new Set<string>();
  const generated = new Set<string>();
  const use = (id: string, takeWhole: boolean) => {
    if (removed.has(id)) return;
    const e = raw.get(id) ?? canonical.get(id);
    if (!e) return;
    inputs.set(id, e);
    if (takeWhole) whole.add(id);
  };
  for (const id of changed) {
    use(id, true);
    // A container that carries `label` shorthand gets its label from it, replacing any bound text it had (the raw
    // model holds stored labels as text elements, e.g. after a restart).
    const relabel = hasLabelShorthand(raw.get(id));
    for (const t of texts.get(id) ?? []) {
      // A label only the canonical side has was generated from the container's `label` shorthand: the SDK
      // regenerates it (same `<id>-label` id) or, if the shorthand is gone, it is removed.
      if (raw.has(t) && !relabel) use(t, true);
      else generated.add(t);
    }
    const container = containerOf(raw.get(id));
    if (container) use(container, true);
    for (const target of targetsOf(raw.get(id))) if (!whole.has(target)) use(target, false);
  }

  const zOf = (e: Raw) => validIndex(e.index) ?? validIndex(canonical.get(e.id)?.index) ?? "~";
  const ordered = [...inputs.values()].sort((a, b) => Number(zOf(a) > zOf(b)) - Number(zOf(a) < zOf(b)));
  const outputs = ordered.length ? ((await prepare(ordered)) as readonly Record<string, unknown>[]) : [];
  const out = new Map(outputs.map((e) => [String(e.id), e]));

  // Candidates: the canonical form of everything this change rewrites.
  const next = new Map<string, CanonicalElement>();
  for (const [id, e] of out) {
    // Taken whole: what changed and its dependents, and anything the SDK generated (labels).
    if (whole.has(id) || generated.has(id) || (!inputs.has(id) && !raw.has(id))) next.set(id, complete(e, now));
  }
  for (const t of generated) if (!out.has(t)) removed.add(t);
  for (const id of changed) if (!next.has(id)) next.set(id, complete(raw.get(id) as Raw, now));
  // A label the change dropped (its text went away) is removed, as are the labels of removed containers.
  for (const id of whole) if (!out.has(id) && !changed.has(id) && containerOf(canonical.get(id))) removed.add(id);
  for (const id of [...removed]) for (const t of texts.get(id) ?? []) if (!raw.has(t)) removed.add(t);
  for (const id of removed) next.delete(id);

  // z-order: the raw model's index, else the stored one, else right after the container (or on top).
  const scene = new Map<string, CanonicalElement>(canonical);
  for (const id of removed) scene.delete(id);
  for (const [id, e] of next) {
    const index = validIndex(raw.get(id)?.index) ?? validIndex(canonical.get(id)?.index);
    next.set(id, { ...e, index });
    scene.set(id, next.get(id) as CanonicalElement);
  }
  // A label is drawn above its container: if the container moved up past it, it goes right after it (unless the
  // change moved the label itself).
  for (const [id, e] of next) {
    const container = containerOf(e);
    const above = container && validIndex(scene.get(container)?.index);
    if (changed.has(id) || !above || !e.index || e.index > above) continue;
    next.set(id, { ...e, index: null });
    scene.set(id, next.get(id) as CanonicalElement);
  }
  const keys = () => [...scene.values()].flatMap((e) => (validIndex(e.index) ? [e.index as string] : [])).sort();
  for (const [id, e] of next) {
    if (e.index) continue;
    const sorted = keys();
    const container = containerOf(e);
    const after = (container && validIndex(scene.get(container)?.index)) || (sorted.at(-1) ?? null);
    const before = after ? (sorted.find((k) => k > after) ?? null) : (sorted[0] ?? null);
    const placed = { ...e, index: indexBetween(after, before) };
    next.set(id, placed);
    scene.set(id, placed);
  }

  // Bindings to removed elements are cut.
  for (const e of scene.values()) {
    if (!isLinearType(e.type)) continue;
    const cut: Record<string, null> = {};
    for (const end of ["start", "end"] as const) {
      const t = bindingTarget(e, end);
      if (t && removed.has(t)) cut[`${end}Binding`] = null;
    }
    if (Object.keys(cut).length) {
      const updated = { ...(next.get(e.id) ?? e), ...cut };
      next.set(e.id, updated);
      scene.set(e.id, updated);
    }
  }

  // boundElements, recomputed for every shape whose bindings may have changed.
  const affected = new Set<string>(next.keys());
  for (const id of [...changed, ...removed])
    for (const t of [...targetsOf(canonical.get(id)), ...targetsOf(raw.get(id))]) affected.add(t);
  for (const id of removed) {
    const c = containerOf(canonical.get(id));
    if (c) affected.add(c);
  }
  for (const e of next.values()) for (const t of targetsOf(e)) affected.add(t);
  const bound = new Map<string, { id: string; type: string }[]>();
  const link = (target: string, entry: { id: string; type: string }) => {
    const list = bound.get(target) ?? [];
    if (!list.some((b) => b.id === entry.id)) list.push(entry);
    bound.set(target, list);
  };
  for (const e of scene.values()) {
    const c = containerOf(e);
    if (c) link(c, { id: e.id, type: "text" });
    if (isLinearType(e.type))
      for (const end of ["start", "end"] as const) {
        const t = bindingTarget(e, end);
        if (t) link(t, { id: e.id, type: e.type });
      }
  }
  for (const id of affected) {
    const e = scene.get(id);
    if (!e) continue;
    const want = bound.get(id) ?? [];
    const have = Array.isArray(e.boundElements) ? e.boundElements : [];
    // Keep the existing order, drop what no longer binds, append what is new.
    const merged = [
      ...have.filter((b) => want.some((w) => w.id === b.id)).map((b) => ({ id: b.id, type: b.type })),
      ...want.filter((w) => !have.some((b) => b.id === w.id)),
    ];
    const value = merged.length ? merged : e.boundElements === null ? null : [];
    if (same(value, e.boundElements)) continue;
    const updated = { ...e, boundElements: value };
    next.set(id, updated);
    scene.set(id, updated);
  }

  // Ops: deletes, then creates and sets in z-order.
  const ops: Op[] = [];
  const gone = [...removed].filter((id) => canonical.has(id));
  if (gone.length) ops.push({ op: "delete", ids: gone });
  const writes = [...next.values()].sort(
    (a, b) => Number((a.index ?? "") > (b.index ?? "")) - Number((a.index ?? "") < (b.index ?? "")),
  );
  for (const e of writes) {
    const old = canonical.get(e.id);
    if (!old || old.type !== e.type) {
      if (old) ops.push({ op: "delete", ids: [e.id] });
      const r = raw.get(e.id);
      const clock = int(r?.version) && r.version >= 1 && int(r?.versionNonce);
      ops.push({
        op: "create",
        element: clock ? e : { ...e, version: 1, versionNonce: newNonce(input.random) },
      });
      continue;
    }
    const fields: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const k of new Set([...Object.keys(old), ...Object.keys(e)])) {
      if (NOT_DIFFED.has(k) || same(old[k], e[k])) continue;
      if (e[k] === undefined) unset.push(k);
      else fields[k] = e[k];
    }
    if (Object.keys(fields).length || unset.length)
      ops.push({ op: "set", id: e.id, fields, ...(unset.length ? { unset } : {}) });
  }
  return { ops, prepared: ordered.length };
}
