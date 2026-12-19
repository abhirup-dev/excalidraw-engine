// Raw board elements and their stable seeds. No IO, so it is unit-tested.

/** An element as the raw board model holds it: agent shorthand (label/start/end) or a full Excalidraw element. */
export type RawElement = Readonly<Record<string, unknown>> & { readonly id: string };

/**
 * A seed derived from the id (FNV-1a), for elements the agent created without one: the SDK would otherwise
 * pick a random seed on every conversion and the hand-drawn strokes would re-wobble on each edit.
 */
export function stableSeed(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return (h >>> 0) % 2 ** 31 || 1;
}

/** Raw elements with a stable seed filled in where missing. */
export const withSeeds = (els: Iterable<RawElement>): RawElement[] =>
  [...els].map((el) => (typeof el.seed === "number" ? el : { ...el, seed: stableSeed(el.id) }));
