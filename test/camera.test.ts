import { expect, test } from "bun:test";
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
  await registry.lifecycle("test", "create");
  const call = () => registry.camera("test", { action: "pan", x: 5, y: 10 });
  await expect(call()).rejects.toThrow("viewer");
  const messages: string[] = [];
  await registry.v2Subscribe(
    { client: { id: "a", kind: "web" }, actor: { kind: "human" }, send: (s) => messages.push(s) },
    "test",
  );
  const before = registry.revision("test")!.rev;
  messages.length = 0;
  await call();
  expect(messages.map((s) => JSON.parse(s).type)).toEqual(["camera"]);
  expect(registry.revision("test")!.rev).toBe(before);
});

test("region focus uses the same viewport math without a synthetic element", () => {
  const region = { action: "focus", x: 1200, y: -300, width: 200, height: 100, padding: 100 };
  expect(cameraShot(region, new Map())).toEqual(cameraShot({ action: "focus", ids: ["a"], padding: 100 }, scene));
  expect(() => cameraShot({ ...region, ids: ["a"] }, scene)).toThrow("without ids");
  expect(() => cameraShot({ ...region, height: 0 }, scene)).toThrow();
});
