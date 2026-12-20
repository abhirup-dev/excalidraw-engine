import Flatbush from "flatbush";
import { labelOverflowWarnings } from "./overflow.ts";
import type { BoardElement } from "./store.ts";

// Inspect axis-aligned shape bounds only. Frames contain children by design, and
// arrows, labels and rotated shapes need different intersection tests.
function bounds(e: BoardElement) {
  const { x, y, width, height } = e;
  if (
    !["rectangle", "ellipse", "diamond", "image"].includes(e.type) ||
    e.angle ||
    e.isDeleted ||
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    width <= 0 ||
    height <= 0
  )
    return [];
  const annotationOf =
    e.customData && typeof e.customData === "object" && "annotationOf" in e.customData
      ? e.customData.annotationOf
      : undefined;
  return [{ id: e.id, type: e.type, annotationOf, x, y, right: x + width, bottom: y + height }];
}

export function layoutWarnings(elements: readonly BoardElement[]) {
  const warnings = labelOverflowWarnings(elements);
  const boxes = elements.flatMap(bounds);
  if (boxes.length < 2) return warnings;
  const index = new Flatbush(boxes.length);
  for (const b of boxes) index.add(b.x, b.y, b.right, b.bottom);
  index.finish();
  for (const [i, b] of boxes.entries()) {
    if (
      index.collides(
        b.x,
        b.y,
        b.right,
        b.bottom,
        (j, x, y, right, bottom) =>
          i !== j &&
          !(b.type === "image" && boxes[j]!.annotationOf === b.id) &&
          !(boxes[j]!.type === "image" && b.annotationOf === boxes[j]!.id) &&
          b.x < right &&
          b.right > x &&
          b.y < bottom &&
          b.bottom > y,
      )
    )
      warnings.push(b.id + " has overlapping bounds");
  }
  return warnings;
}
