import { expect, test } from "bun:test";
import { contents, destination, sectionAtViewport } from "../client/contents";

const heading = (id: string, text: string, x: number, y: number) => ({
  type: "text",
  id,
  text,
  x,
  y,
  width: 210,
  height: 42,
  fontSize: 36,
});

test("headings use numeric order and ignore labels, deleted text and small copy", () => {
  const a = heading("a", "10  Timing", 0, 0);
  const b = heading("b", "2. Packet", 0, 800);
  expect(
    contents([
      a,
      b,
      { ...a, id: "c", containerId: "shape" },
      { ...b, id: "d", isDeleted: true },
      { ...b, id: "e", fontSize: 18 },
      heading("f", "24", 0, 0),
    ]).map((s) => s.id),
  ).toEqual(["b", "a"]);
});

test("frame names and normalized bounds follow edits, without duplicate headings inside", () => {
  const f = { ...heading("frame", "", 0, 0), width: 320, height: 240, type: "frame", name: "Overview" };
  const items = [f, { ...heading("child", "01  Hello", 32, 32), frameId: f.id }];
  expect(contents(items).map((s) => s.title)).toEqual(["Overview"]);
  f.name = "Revised";
  f.x = 200;
  f.width = -400;
  expect(contents(items)[0]).toMatchObject({
    title: "Revised",
    x: 200,
    bounds: { x: -200, y: 0, width: 400, height: 240 },
  });
  expect(destination(items, "frame")).toBe("frame");
  expect(destination([], "frame")).toBeUndefined();
});

test("unframed headings store anchor bounds while destination computes full resized grid bounds", () => {
  const box = { id: "box", type: "rectangle", x: 20, y: 70, width: 400, height: 300 };
  const items = [heading("a", "01  Intro", 0, 0), heading("b", "02  Frame", 500, 0), heading("c", "03  Next", 0, 500), box];
  expect(contents(items).find((s) => s.id === "a")?.bounds).toEqual({ x: 0, y: 0, width: 210, height: 42 });
  expect(destination(items, "a")).toEqual({ x: 0, y: 0, width: 420, height: 370 });
  box.height = 350;
  expect(destination(items, "a")).toMatchObject({ height: 420 });
});

test("sectionAtViewport tracks manual pan/zoom and clears stale titles", () => {
  const sections = contents([
    heading("a", "01  Intro", 0, 0),
    heading("b", "02  API", 500, 0),
    heading("c", "03  Data", 1000, 0),
  ]);
  // Centered on heading a while neighbor b peeks in.
  expect(sectionAtViewport(sections, [-430, -215, 850, 585])).toBe("a");
  // Manually panned over heading b.
  expect(sectionAtViewport(sections, [200, -100, 1100, 500])).toBe("b");
  // Panned away into empty space.
  expect(sectionAtViewport(sections, [2400, 2400, 3200, 3000])).toBe("");
  // Only a tiny corner of heading a remains visible.
  expect(sectionAtViewport(sections, [-900, -900, 40, 10])).toBe("");
  // Zoomed out so all heading anchors are visible (whole board).
  expect(sectionAtViewport(sections, [-100, -100, 1600, 600])).toBe("");
  // Unframed heading anchor scrolled above viewport clears rather than guessing bounds.
  expect(sectionAtViewport(sections, [0, 120, 420, 360])).toBe("");
  // Empty or degenerate viewports.
  expect(sectionAtViewport([], [0, 0, 100, 100])).toBe("");
  expect(sectionAtViewport(sections, [0, 0, 0, 100])).toBe("");
});

test("sectionAtViewport tracks named frame bounds including deep zoom and overlaps", () => {
  const overlap = contents([
    { id: "outer", type: "frame", name: "Outer", x: 0, y: 0, width: 1000, height: 800 },
    { id: "inner", type: "frame", name: "Inner", x: 200, y: 200, width: 300, height: 200 },
  ]);
  expect(sectionAtViewport(overlap, [250, 250, 350, 320])).toBe("inner");
  expect(sectionAtViewport(overlap, [600, 100, 950, 700])).toBe("outer");
  expect(sectionAtViewport(overlap, [1400, 100, 1800, 700])).toBe("");

  const single = contents([{ id: "only", type: "frame", name: "Only", x: 0, y: 0, width: 400, height: 300 }]);
  expect(sectionAtViewport(single, [50, 50, 200, 150])).toBe("only");
  expect(sectionAtViewport(single, [1200, 1200, 1600, 1500])).toBe("");
});
