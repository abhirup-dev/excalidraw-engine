import { expect, test } from "bun:test";
import { handle } from "../src/board/http.ts";
import { cameraShot } from "../src/board/shot.ts";
import { frameShot, interpolateCamera, toWorld } from "../src/canvas/camera.ts";
import { DEFAULT_STYLE, newElement } from "../src/canvas/edit.ts";
import { Registry } from "../src/sidecar/boards.ts";

const start = { zoom: 1, offsetX: 0, offsetY: 0 };
const box = { ...newElement("rectangle", 1200, -300, DEFAULT_STYLE, "a", 1), width: 200, height: 100 };
const scene = new Map([["a", box]]);
test("focus, pan, and zoom keep the requested world center", () => {
  const goal = frameShot(start, 800, 600, cameraShot({ action: "focus", ids: ["a"], padding: 100 }, scene));
  expect(goal.zoom).toBe(3);
  expect(toWorld(goal, [400, 300])).toEqual([1300, -250]);
  const pan = frameShot(goal, 800, 600, cameraShot({ action: "pan", x: -100, y: 30 }, scene));
  const zoom = frameShot(pan, 800, 600, cameraShot({ action: "zoom", zoom: 2 }, scene));
  expect(toWorld(zoom, [400, 300])).toEqual([1200, -220]);
  expect(interpolateCamera(start, goal, 1)).toEqual(goal);
  expect(() => cameraShot({ action: "focus", ids: ["missing"] }, scene)).toThrow("existing");
  expect(() => cameraShot({ action: "zoom", zoom: 0 }, scene)).toThrow("zoom");
});
test("board camera broadcasts only to subscribers and creates no history or patches", async () => {
  const registry = new Registry(async () => [box]);
  const call = () =>
    handle(
      registry,
      new Request("http://localhost/b/test/api/camera", {
        method: "POST",
        body: JSON.stringify({ action: "pan", x: 5, y: 10 }),
      }),
    );
  expect((await call()).status).toBe(409);
  const messages: string[] = [];
  await registry.subscribe({ send: (data) => messages.push(data) }, "test");
  const before = registry.get("test").rev;
  messages.length = 0;
  expect((await call()).status).toBe(200);
  expect(messages.map((s) => JSON.parse(s).msg.type)).toEqual(["camera"]);
  expect(registry.get("test").rev).toBe(before);
  expect(registry.get("test").writer.canUndo).toBe(false);
});
