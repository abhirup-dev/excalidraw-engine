// The v1 view of canonical elements (eng-2xt.3.30). Agents write shorthand: `label` on a container (the SDK then
// generates a bound text `<id>-label`, or `<id>:label` for a diagram block's node) and `start`/`end` on an arrow. The
// store holds complete elements. The raw model is a projection of the store: a generated label is folded back into
// its container's `label`, so updating, deleting or regenerating the container behaves the same before and after an
// engine restart. Arrows keep their bindings in the raw model (shorthand there would reroute editor-drawn arrows on
// every edit); REST reads show `start`/`end` from them.
import type { BoardElement } from "./store.ts";

type Get = (id: string) => BoardElement | undefined;

/** What a `label` shorthand carries over from its bound text. */
const LABEL_FIELDS = ["fontSize", "fontFamily", "strokeColor", "textAlign", "verticalAlign"] as const;

const labelSuffixes = ["-label", ":label"];
const labelIds = (container: string) => labelSuffixes.map((suffix) => container + suffix);

/** The text `container`'s `label` shorthand generated, when it has one. */
export function generatedLabel(container: BoardElement, get: Get): BoardElement | undefined {
  for (const id of labelIds(container.id)) {
    const t = get(id);
    if (t?.type === "text" && t.containerId === container.id && t.isDeleted !== true) return t;
  }
  return undefined;
}

/**
 * One canonical element as the raw model shows it: a container with a generated label carries it as `label` (and no
 * `boundElements` entry for it); a generated label itself is null (its container shows it).
 */
export function rawView(e: BoardElement, get: Get): BoardElement | null {
  if (e.type === "text" && typeof e.containerId === "string") {
    const container = get(e.containerId);
    if (container && generatedLabel(container, get)?.id === e.id) return null;
  }
  const t = generatedLabel(e, get);
  if (!t) return e;
  const label: Record<string, unknown> = { text: typeof t.originalText === "string" ? t.originalText : t.text };
  for (const key of LABEL_FIELDS) if (t[key] !== undefined) label[key] = t[key];
  if (t.id !== `${e.id}-label`) label.id = t.id;
  const bound = Array.isArray(e.boundElements)
    ? (e.boundElements as { id?: unknown }[]).filter((b) => b?.id !== t.id)
    : e.boundElements;
  return { ...e, label, boundElements: bound };
}

/** Ids whose raw view depends on `id`'s element: its container if it is a label, its generated labels if not. */
export function viewDependents(id: string, get: Get): string[] {
  const e = get(id);
  const container = e?.type === "text" && typeof e.containerId === "string" ? [e.containerId] : [];
  // A folded label has no raw entry. After a deletion or reparenting the old
  // container is still identifiable by the two generated-id conventions.
  const suffix = labelSuffixes.find((suffix) => id.endsWith(suffix));
  const previous = suffix && id.slice(0, -suffix.length);
  return [...container, ...(previous ? [previous] : []), ...labelIds(id)];
}

/** An element as REST reads return it: an arrow shows `start`/`end` for the shapes its bindings name. */
export function readView(e: BoardElement): BoardElement {
  if (e.type !== "arrow" && e.type !== "line") return e;
  const ends: Record<string, { id: string }> = {};
  for (const end of ["start", "end"] as const) {
    const id = (e[`${end}Binding`] as { elementId?: unknown } | null | undefined)?.elementId;
    if (e[end] == null && typeof id === "string" && id) ends[end] = { id };
  }
  return Object.keys(ends).length ? { ...e, ...ends } : e;
}
