import { test, expect } from "bun:test";
import { targets, readReview, bounds, type Shape } from "./model";
const rect: Shape = { id: "r", type: "rectangle", angle: 0, x: 10, y: 10, width: 50, height: 20 };
test("marquee deduplicates bound labels and includes separate components in either direction", () => {
  const shapes = [rect, { ...rect, id: "text", type: "text", containerId: "r" }, { ...rect, id: "b", x: 80 }];
  expect(targets(shapes, [101, 41], [0, 0], 1)).toEqual(["b", "r"]);
  expect(targets(shapes, [15, 18], [15, 18], 1)).toEqual(["r"]);
});
test("rotated shapes, negative line points and pie interiors", () => {
  const rotated = { ...rect, angle: Math.PI / 2 };
  expect(bounds(rotated).top).toBeCloseTo(-5);
  expect(targets([rotated], [35, -1], [35, -1], 2)).toEqual(["r"]);
  const slice: Shape = {
    ...rect,
    type: "line",
    points: [
      [0, 0],
      [-80, 0],
      [0, 80],
      [0, 0],
    ],
  };
  expect(targets([slice], [-10, 30], [-10, 30], 1)).toEqual([]);
  expect(targets([{ ...slice, polygon: true }], [-10, 30], [-10, 30], 1)).toEqual(["r"]);
});
test("invalid thread records cannot be silently replaced", () => {
  expect(readReview(null).threads).toEqual([]);
  expect(() => readReview('{"threads":[{}],"labels":{}}')).toThrow();
});
