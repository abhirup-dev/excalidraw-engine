import { syncInvalidIndices } from "@excalidraw/element";
import { byIndex, fractionalIndex, strictlyOrdered } from "../protocol/order.ts";
import { orderKey } from "./upstream/core/expand-elements.js";
/** Native layer keys determine the order of indexed elements. Unindexed elements keep their array slots. */
export function layerOrder<T extends { id: string; index?: unknown }>(
  elements: readonly T[],
): (T & { index: string })[] {
  if (strictlyOrdered(elements)) return elements.slice();
  const slots = elements.map((element) => ({ element, index: fractionalIndex(element.index) }));
  const indexed = slots.filter((slot): slot is typeof slot & { index: string } => slot.index !== null);
  indexed.sort(byIndex);
  let next = 0;
  const ordered = slots.map((slot) => (slot.index === null ? slot : (indexed[next++] ?? slot)));
  // The SDK fills gaps in-place. Run it on copies so index repair does not change real element revisions.
  const seen = new Set<string>();
  const keys = ordered.map(({ element, index }) => {
    const valid = index !== null && !seen.has(index);
    if (valid) seen.add(index);
    return { id: element.id, index: valid ? index : null, version: 0 };
  });
  const repaired = syncInvalidIndices(keys as unknown as Parameters<typeof syncInvalidIndices>[0]);
  return ordered.map(({ element }, at) => {
    const index = repaired[at]?.index ?? orderKey(at);
    return element.index === index ? (element as T & { index: string }) : { ...element, index };
  });
}
