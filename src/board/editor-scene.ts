import { isCanvasElement } from "../canvas/types.ts";
import { layerOrder } from "./order.ts";
import { withPaints } from "./paints.ts";
import { prepare } from "./render.ts";
import { fnv1a } from "./upstream/core/expand-elements.js";

type RawElement = Readonly<Record<string, unknown>> & { readonly id: string };
type Element = RawElement & { readonly type: string; readonly isDeleted?: boolean };

function isNative(el: RawElement): boolean {
  return (
    !el.label &&
    !el.start &&
    !el.end &&
    typeof el.isDeleted === "boolean" &&
    ["width", "height", "angle", "seed", "version"].every((key) => Number.isFinite(el[key]))
  );
}

const serverFields = new Set(["createdAt", "updatedAt", "syncedAt", "syncTimestamp", "source", "paints"]);

function nativeFields(raw: RawElement, prepared: Element, active: ReadonlySet<string>): Element {
  const element = {
    ...prepared,
    ...Object.fromEntries(Object.entries(raw).filter(([key, value]) => !serverFields.has(key) && value !== undefined)),
  };
  // The SDK repairs backlinks and calculates label placement against the current container geometry.
  element.boundElements = prepared.boundElements;
  if (raw.containerId && raw.type === "text") {
    for (const key of ["x", "y", "width", "height", "containerId"]) element[key] = prepared[key];
  }
  if (raw.type === "arrow" || raw.type === "line") {
    for (const key of ["startBinding", "endBinding"]) {
      const id = (raw[key] as { elementId?: string } | undefined)?.elementId;
      if (id && !active.has(id)) element[key] = prepared[key];
    }
  }
  return element;
}

function editorFields(raw: RawElement, prepared: Element, active: ReadonlySet<string>): Element {
  const element = isNative(raw) ? nativeFields(raw, prepared, active) : { ...prepared };
  return {
    ...element,
    ...(raw.type === "line" && typeof raw.polygon === "boolean" ? { polygon: raw.polygon } : {}),
    index: raw.index,
    version: Number.isSafeInteger(raw.version) ? raw.version : prepared.version,
    versionNonce: Number.isSafeInteger(raw.versionNonce)
      ? raw.versionNonce
      : (fnv1a(`${raw.id}:nonce`) % 2147483646) + 1,
    updated: raw.updated ?? (Date.parse(String(raw.updatedAt)) || prepared.updated),
  };
}

/**
 * Raw elements (shorthand or complete) to complete elements, keeping editor-authored fields where possible. Works on
 * any subset of a board: no paints, no filtering, every type kept. Ingest (src/core/ingest.ts) is the caller.
 */
export async function prepareElements(raw: readonly RawElement[]): Promise<Element[]> {
  const ordered = layerOrder(raw);
  const originals = new Map(ordered.map((element) => [element.id, element]));
  const converted = (await prepare(ordered)) as Element[];
  const active = new Set(converted.filter((element) => element.isDeleted !== true).map(({ id }) => id));
  return converted.map((element) => {
    const source = originals.get(element.id);
    return source ? editorFields(source, element, active) : { ...element, index: null };
  });
}

/** Keep editor-authored fields where possible while expanding shorthand and rendering Herdr's paths. */
export async function prepareEditorScene(raw: readonly RawElement[]) {
  const prepared: { type: string; isDeleted?: boolean }[] = layerOrder(await prepareElements(raw));
  return withPaints(prepared.filter(isCanvasElement));
}
