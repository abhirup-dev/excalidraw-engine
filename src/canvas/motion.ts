import type { CanvasElement, Point } from "./types.ts";

// Presentation only. Interpolate by distance so short segments don't slow the pulse.
export function flowPoint(e: CanvasElement, time: number): Point | null {
  if ((e.type !== "arrow" && e.type !== "line") || e.customData?.flow !== true || e.isDeleted || e.points.length < 2)
    return null;
  const lengths = e.points.slice(1).map(([x, y], i) => Math.hypot(x - e.points[i]![0], y - e.points[i]![1]));
  let remaining = ((time % 2200) / 2200) * lengths.reduce((a, b) => a + b, 0);
  for (const [i, d] of lengths.entries()) {
    if (d > 0 && remaining <= d) {
      const a = e.points[i]!,
        b = e.points[i + 1]!;
      const x = a[0] + ((b[0] - a[0]) * remaining) / d - e.width / 2;
      const y = a[1] + ((b[1] - a[1]) * remaining) / d - e.height / 2;
      return [
        e.x + e.width / 2 + x * Math.cos(e.angle) - y * Math.sin(e.angle),
        e.y + e.height / 2 + x * Math.sin(e.angle) + y * Math.cos(e.angle),
      ];
    }
    remaining -= d;
  }
  return null;
}
