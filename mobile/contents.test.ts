import { test, expect } from "bun:test";
import { contents, destination } from "../client/contents";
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
  const a = heading("a", "10  Timing", 0, 0),
    b = heading("b", "2. Packet", 0, 800);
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
test("frame names and geometry follow edits, without duplicate headings inside", () => {
  const f = { ...heading("frame", "", 0, 0), type: "frame", name: "Overview" };
  const items = [f, { ...heading("child", "01  Hello", 32, 32), frameId: f.id }];
  expect(contents(items).map((s) => s.title)).toEqual(["Overview"]);
  f.name = "Revised";
  f.x = 200;
  expect(contents(items)[0]).toMatchObject({ title: "Revised", x: 200 });
  expect(destination(items, "frame")).toBe("frame");
  expect(destination([], "frame")).toBeUndefined();
});
test("grid boundaries exclude adjacent rows and columns and follow resized shapes", () => {
  const box = { id: "box", type: "rectangle", x: 20, y: 70, width: 400, height: 300 };
  const items = [
    heading("a", "01  Intro", 0, 0),
    heading("b", "02  Frame", 500, 0),
    heading("c", "03  Next", 0, 500),
    box,
  ];
  expect(destination(items, "a")).toEqual({ x: 0, y: 0, width: 420, height: 370 });
  box.height = 350;
  expect(destination(items, "a")).toMatchObject({ height: 420 });
});
