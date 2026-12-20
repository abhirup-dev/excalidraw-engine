import type { Bounds } from "./camera.ts";
import type { CanvasElement } from "./types.ts";

/** World bounds of all elements (axis-aligned, ignoring rotation and stroke width), or null when empty. */
export function sceneBounds(order: readonly CanvasElement[]): Bounds | null {
  if (!order.length) return null;
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const e of order) {
    const pts = "points" in e && e.points.length ? e.points : [[0, 0] as const, [e.width, e.height] as const];
    for (const [px, py] of pts) {
      minX = Math.min(minX, e.x + px);
      minY = Math.min(minY, e.y + py);
      maxX = Math.max(maxX, e.x + px);
      maxY = Math.max(maxY, e.y + py);
    }
  }
  return { minX, minY, maxX, maxY };
}
