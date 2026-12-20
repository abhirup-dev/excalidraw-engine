import { describe, expect, test } from "bun:test";
import { applyPatch, portableElements } from "../src/board/operations.ts";
import { sceneFile } from "../src/board/scene-file.ts";
import { Board, readBlocks, readBoardState } from "../src/board/store.ts";
import { importSceneEnvelopeSchema, savedSceneEnvelopeSchema } from "../src/core/scene-schema.ts";

describe("board store", () => {
  test("arrow start/end resolve to edge points and follow a moved shape", () => {
    const b = new Board();
    b.batch([
      { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
      { id: "c", type: "rectangle", x: 300, y: 0, width: 100, height: 50 },
      { id: "ar", type: "arrow", x: 0, y: 0, start: { id: "a" }, end: { id: "c" } },
    ]);
    expect(b.get("ar")).toMatchObject({ x: 108, y: 25, start: { id: "a" }, end: { id: "c" } });
    expect((b.get("ar").points as number[][])[1]?.[0]).toBeCloseTo(184);
    b.update("a", { x: 10 });
    expect(b.get("ar").x).toBe(118);
    expect(b.get("ar").version).toBe(2);
  });

  test("an imported arrow rebinds and disconnects in the saved scene", () => {
    const board = new Board();
    board.batch([
      { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
      { id: "b", type: "rectangle", x: 200, y: 0, width: 100, height: 50 },
      { id: "c", type: "rectangle", x: 400, y: 0, width: 100, height: 50 },
      { id: "arrow", type: "arrow", x: 0, y: 0, start: { id: "a" }, end: { id: "b" } },
    ]);
    board.batch(sceneFile(board.list()).elements, true);
    board.update("arrow", { end: { id: "c" } });
    const reopened = new Board();
    reopened.batch(sceneFile(board.list()).elements, true);
    expect(reopened.get("arrow")).toMatchObject({
      startBinding: { elementId: "a" },
      endBinding: { elementId: "c" },
    });
    expect(reopened.get("b").boundElements).toEqual([]);
    expect(reopened.get("c").boundElements).toEqual([{ id: "arrow", type: "arrow" }]);
    reopened.update("arrow", { end: null });
    reopened.batch(sceneFile(reopened.list()).elements, true);
    expect(reopened.get("arrow").endBinding).toBeNull();
    expect(reopened.get("c").boundElements).toEqual([]);
  });

  test("validates type and coordinates; unknown ids are 404", () => {
    const b = new Board();
    expect(() => b.create({ type: "bogus", x: 0, y: 0 })).toThrow("Invalid element type");
    expect(() => b.create({ type: "rectangle", x: "1", y: 0 })).toThrow("x:");
    expect(() => b.update("nope", { x: 1 })).toThrow(expect.objectContaining({ status: 404 }));
  });

  test("a rejected replace batch leaves the scene as it was", () => {
    const b = new Board();
    b.create({ id: "keep", type: "ellipse", x: 0, y: 0 });
    expect(() =>
      b.batch(
        [
          { type: "rectangle", x: 0, y: 0 },
          { type: "nope", x: 0, y: 0 },
        ],
        true,
      ),
    ).toThrow();
    expect([...b.elements.keys()]).toEqual(["keep"]);
  });

  test("text edits keep originalText in step; snapshots are copies", () => {
    const b = new Board();
    b.create({ id: "t", type: "text", x: 0, y: 0, text: "a", originalText: "a" });
    const snap = b.saveSnapshot("s");
    b.update("t", { text: "b" });
    expect(b.get("t").originalText).toBe("b");
    expect(snap.elements[0]?.text).toBe("a");
  });

  test("raw board element checks keep extensions and shorthand, reject bad shapes and preserve error messages", () => {
    const b = new Board();
    const custom = { nested: true };
    const created = b.create({
      id: "r1",
      type: "rectangle",
      x: 1,
      y: 2,
      label: { text: "Hi" },
      customData: custom,
    });
    expect(created.label).toEqual({ text: "Hi" });
    expect(created.customData).toBe(custom);
    expect(() => b.create({ id: 123, type: "bogus", x: 0, y: 0 })).toThrow("Invalid element type: bogus");
    expect(() => b.create({ type: "rectangle", x: Number.NaN, y: 0 })).toThrow("x: Expected number, received number");
    expect(() => b.create({ type: "rectangle", x: 0 })).toThrow("y: Expected number, received undefined");
    expect(() => b.create({ type: "rectangle", x: 0, y: 0, width: null })).toThrow(
      "width: Expected number, received object",
    );
    expect(() => b.create({ type: "rectangle", x: 0, y: 0, id: 42 })).toThrow("id: Expected string");
    expect(() => b.create([] as unknown as Record<string, unknown>)).toThrow("Expected an element object");
    expect(() => b.batch("nope")).toThrow("Expected an array of elements");
    expect(() => b.update("r1", { height: Number.POSITIVE_INFINITY })).toThrow(
      "height: Expected number, received number",
    );
  });

  test("readBoardState and readBlocks preserve raw references and enforce structural and domain integrity", () => {
    const raw = {
      id: "custom-1",
      type: "future-upstream-type",
      x: 10,
      y: 20,
      width: null,
      height: undefined,
      customData: { keep: true },
    };
    const block = { id: "blk1", source: "flowchart TD\nA-->B", x: 0, y: 0, members: ["blk1:a"] };
    const snap = { name: "v1", createdAt: "2026-01-01T00:00:00.000Z", elements: [raw], blocks: [block] };
    const state = readBoardState([raw], [block], [snap]);
    expect(state.elements[0]).toBe(raw);
    expect(state.snapshots[0]?.elements[0]).toBe(raw);
    expect(() => readBoardState("nope", [], [])).toThrow("Expected saved elements");
    expect(() => readBoardState([null], [], [])).toThrow("Expected a saved element object");
    expect(() => readBoardState([{ ...raw, id: "" }], [], [])).toThrow("Invalid or duplicate saved element ID");
    expect(() => readBoardState([raw, raw], [], [])).toThrow("Invalid or duplicate saved element ID");
    expect(() => readBoardState([{ ...raw, type: "" }], [], [])).toThrow("Invalid saved element type");
    expect(() => readBoardState([{ ...raw, x: Number.NaN }], [], [])).toThrow("Invalid saved element position");
    expect(() => readBoardState([{ ...raw, width: "10" }], [], [])).toThrow("Invalid saved element size");
    expect(() => readBoardState([], [], "nope")).toThrow("Expected saved snapshots");
    expect(() => readBoardState([], [], [{}])).toThrow("Invalid or duplicate saved snapshot");
    expect(() => readBoardState([], [], [snap, snap])).toThrow("Invalid or duplicate saved snapshot");
    expect(() => readBoardState([], [], [{ name: "v1", createdAt: "t", elements: "bad" }])).toThrow(
      "Expected saved elements",
    );
    expect(() => readBlocks("nope")).toThrow("Expected a diagram block array");
    expect(() => readBlocks([[]])).toThrow("Invalid diagram block");
    expect(() => readBlocks([{ ...block, source: "   " }])).toThrow("Invalid or duplicate diagram block");
    expect(() => readBlocks([block, block])).toThrow("Invalid or duplicate diagram block");
    expect(() => readBlocks([{ ...block, members: [123] }])).toThrow(
      'Invalid or duplicate member of diagram block "blk1"',
    );
    expect(() => readBlocks([{ ...block, members: ["other:a"] }])).toThrow(
      'Invalid or duplicate member of diagram block "blk1"',
    );
    expect(() => readBlocks([block, { ...block, id: "blk2", members: ["blk1:a"] }])).toThrow(
      'Invalid or duplicate member of diagram block "blk2"',
    );
  });

  test("applyPatch and portableElements enforce Zod patch payload checks and keep extensions", () => {
    const b = new Board();
    const extra = { keep: 1 };
    const result = applyPatch(b, {
      id: "tx-1",
      shorthand: true,
      create: [{ id: "p1", type: "rectangle", x: 0, y: 0, text: "hi", customData: extra }],
      update: [{ id: "p1", set: { x: 25 } }],
    } as Record<string, unknown>);
    expect(result.created[0]?.customData).toBe(extra);
    expect(result.updated[0]?.x).toBe(25);
    expect(() => applyPatch(b, null as unknown as Record<string, unknown>)).toThrow("Expected an object");
    expect(() => applyPatch(b, { create: "nope" as unknown as Record<string, unknown>[] })).toThrow(
      "Expected an array of operations",
    );
    expect(() => applyPatch(b, { update: [{}] })).toThrow('Every update entry needs an "id"');
    expect(() => applyPatch(b, { update: [{ id: "p1", set: { x: 1 }, y: 2 }] })).toThrow("Use direct fields or set");
    expect(() => applyPatch(b, { update: [{ id: "p1", set: [] }] })).toThrow("Expected an object");
    expect(() => applyPatch(b, { delete: [""] })).toThrow("Expected a nonempty identifier");
    expect(() => portableElements("nope", undefined)).toThrow("Expected elements");
    expect(() => portableElements([null], undefined)).toThrow("Expected an object");
  });

  test("scene envelope schemas validate structure while preserving extensions", () => {
    const custom = { plugin: "v1" };
    const imported = importSceneEnvelopeSchema.parse({
      elements: [{ id: "a" }],
      files: custom,
      appState: { theme: "dark" },
    });
    expect(imported.files).toBe(custom);
    expect(importSceneEnvelopeSchema.safeParse({ elements: [], type: "other" }).success).toBe(false);
    expect(importSceneEnvelopeSchema.safeParse({ elements: "nope", type: "other" }).error?.issues[0]?.path[0]).toBe(
      "elements",
    );

    const saved = savedSceneEnvelopeSchema.parse({
      type: "excalidraw",
      version: 2,
      elements: [],
      files: custom,
      herdrDraw: { rawElements: [], extraMeta: true },
    });
    expect(saved.files).toBe(custom);
    expect(saved.herdrDraw?.extraMeta).toBe(true);
    expect(savedSceneEnvelopeSchema.safeParse({ type: "excalidraw", version: 1, elements: [] }).success).toBe(false);
    expect(
      savedSceneEnvelopeSchema.safeParse({ type: "excalidraw", version: 2, elements: [], herdrDraw: [] }).success,
    ).toBe(false);
  });
});
