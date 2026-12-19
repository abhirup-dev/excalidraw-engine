import { expect, test } from "bun:test";
import { prepareElements } from "../src/board/editor-scene.ts";
import { PaintCache } from "../src/board/paint-cache.ts";
import type { CanvasElement } from "../src/canvas/types.ts";
import { complete } from "../src/core/ingest.ts";
import { Registry, type Viewer } from "../src/sidecar/boards.ts";

const shape = (id: string, extra: Record<string, unknown> = {}) =>
  complete({ id, type: "rectangle", x: 0, y: 0, width: 100, height: 50, ...extra }, 1) as unknown as CanvasElement;

test("a cache hit after no change, a miss after an edit", () => {
  const cache = new PaintCache();
  const a = shape("a");
  const first = cache.paint(a);
  expect(cache.misses).toBe(1);
  expect((first as unknown as { paints?: unknown[] }).paints?.length).toBeGreaterThan(0);
  // Same clock: the cached result, not a recomputation.
  expect(cache.paint({ ...a })).toBe(first);
  expect(cache.hits).toBe(1);
  // An edit moves the clock: recomputed.
  const edited = { ...a, width: 300, version: 2, versionNonce: 77 } as CanvasElement;
  const second = cache.paint(edited);
  expect(cache.misses).toBe(2);
  expect(second).not.toBe(first);
  expect(cache.size).toBe(1);
  // Text carries no paints and is never cached.
  const text = complete({ id: "t", type: "text", x: 0, y: 0, text: "hi" }, 1) as unknown as CanvasElement;
  expect(cache.paint(text)).toBe(text);
  expect(cache.size).toBe(1);
  cache.forget("a");
  expect(cache.size).toBe(0);
});

test("a labelled arrow is repainted when its label changes, even if the arrow did not", () => {
  const cache = new PaintCache();
  const arrow = complete(
    {
      id: "ar",
      type: "arrow",
      x: 0,
      y: 0,
      width: 200,
      height: 0,
      points: [
        [0, 0],
        [200, 0],
      ],
    },
    1,
  ) as unknown as CanvasElement;
  const label = complete(
    { id: "ar-label", type: "text", x: 80, y: -10, width: 40, height: 20, text: "go", containerId: "ar" },
    1,
  ) as unknown as CanvasElement;
  cache.paint(arrow, label);
  cache.paint(arrow, label);
  expect([cache.hits, cache.misses]).toEqual([1, 1]);
  cache.paint(arrow, { ...label, version: 2, versionNonce: 5 } as CanvasElement);
  expect([cache.hits, cache.misses]).toEqual([1, 2]);
});

const W = { client: "test", actor: { kind: "agent" } };
const settle = (boards: Registry, id: string) => boards.get(id).settled();

test("the live board paints on demand: cached across subscribers, never for web viewers", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  await boards.write(
    "p",
    (b) =>
      b.batch([
        { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
        { id: "b", type: "ellipse", x: 200, y: 0, width: 100, height: 50 },
        { id: "c", type: "diamond", x: 400, y: 0, width: 100, height: 50 },
      ]),
    W,
  );
  await settle(boards, "p");
  const live = boards.get("p");

  // A web viewer alone: nothing is painted.
  const web: string[] = [];
  const viewer: Viewer = { paints: false, send: (d) => web.push(d) };
  await boards.subscribe(viewer, "p");
  await boards.write("p", (b) => b.update("a", { x: 10 }), W);
  await settle(boards, "p");
  expect([live.paints.hits, live.paints.misses]).toEqual([0, 0]);
  expect(web.some((d) => d.includes('"paints"'))).toBe(false);

  // The first mod: three shapes painted once.
  const mod: string[] = [];
  await boards.subscribe({ send: (d) => mod.push(d) }, "p");
  expect([live.paints.hits, live.paints.misses]).toEqual([0, 3]);
  expect(mod.some((d) => d.includes('"paints"'))).toBe(true);
  // A second mod: served from cache.
  await boards.subscribe({ send: () => {} }, "p");
  expect([live.paints.hits, live.paints.misses]).toEqual([3, 3]);
  // An edit: only the changed shape is repainted, once for both mods.
  await boards.write("p", (b) => b.update("b", { strokeColor: "#ff0000" }), W);
  await settle(boards, "p");
  expect([live.paints.hits, live.paints.misses]).toEqual([3, 4]);
  // The web viewer's copy of that patch still has no paints.
  expect(web.at(-1)).toContain('"patch"');
  expect(web.at(-1)).not.toContain('"paints"');
  expect(mod.at(-1)).toContain('"paints"');
});
