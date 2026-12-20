import { describe, expect, test } from "bun:test";
import { sceneFile } from "../src/board/scene-file.ts";
import { Board } from "../src/board/store.ts";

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
});
