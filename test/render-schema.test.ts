import { expect, test } from "bun:test";
import {
  blockPositionOptionsSchema,
  cameraOptionsSchema,
  renderJobSchema,
  renderReplySchema,
  screenshotOptionsSchema,
} from "../src/board/render-schema.ts";

test("render worker envelopes validate the outer message and keep job args shallow", () => {
  expect(renderJobSchema.parse({ id: 1, kind: "prepare", args: [[{ arbitrary: true }]] })).toEqual({
    id: 1,
    kind: "prepare",
    args: [[{ arbitrary: true }]],
  });
  expect(renderJobSchema.safeParse({ id: 0, kind: "prepare", args: [] }).success).toBe(false);
  expect(renderReplySchema.safeParse({ type: "failed", id: 1, error: { name: "Error", message: "bad" } }).success).toBe(
    true,
  );
  expect(renderReplySchema.safeParse({ type: "done", id: 1 }).success).toBe(false);
});

test("screenshot and camera options validate inputs without inspecting nested scene data", () => {
  expect(screenshotOptionsSchema.parse({ format: "svg", elementIds: ["a", "b"], extension: { kept: true } })).toEqual({
    format: "svg",
    elementIds: ["a", "b"],
  });
  expect(screenshotOptionsSchema.safeParse({ format: "png", elementIds: [1] }).success).toBe(false);
  expect(cameraOptionsSchema.safeParse({ action: "pan", x: 1, y: 2, ids: ["id"] }).success).toBe(true);
  expect(cameraOptionsSchema.safeParse({ action: "pan", x: 1 }).success).toBe(false);
  expect(cameraOptionsSchema.safeParse({ action: "focus", ids: [1] }).success).toBe(false);
});

test("block position options require a finite x/y pair", () => {
  expect(blockPositionOptionsSchema.safeParse({}).success).toBe(true);
  expect(blockPositionOptionsSchema.safeParse({ x: 1, y: 2, source: "graph" }).success).toBe(true);
  expect(blockPositionOptionsSchema.safeParse({ x: 1 }).success).toBe(false);
  expect(blockPositionOptionsSchema.safeParse({ x: Number.NaN, y: 2 }).success).toBe(false);
});
