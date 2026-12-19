import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateFractionalIndices } from "@excalidraw/element";
import { readReview } from "../client/annotations/model.ts";
import { attachment } from "../src/core/media.ts";
import { Board, readBlocks } from "../src/board/store.ts";
import { openStore } from "./support/legacy-reviews.ts";
import { BoardSaver } from "../src/sidecar/save.ts";
import {
  buildReview,
  buildScene,
  FIXTURE_BOARD,
  type FixtureScene,
  ids,
  REVIEW_PATH,
  SCENE_PATH,
  serialize,
} from "./fixtures/base.ts";

type Element = FixtureScene["elements"][number];
type Ref = { id: string; type: string };
type Binding = { elementId: string; fixedPoint: [number, number]; mode: string };

const sceneText = fs.readFileSync(SCENE_PATH, "utf8");
const reviewText = fs.readFileSync(REVIEW_PATH, "utf8");
const scene = JSON.parse(sceneText) as FixtureScene;
const byId = new Map(scene.elements.map((e) => [e.id, e]));
const el = (id: string): Element => {
  const found = byId.get(id);
  if (!found) throw new Error(`fixture has no element ${id}`);
  return found;
};
const refs = (e: Element) => (e.boundElements ?? []) as Ref[];
const box = (e: Element) => {
  const [left, top, width, height] = [e.x, e.y, e.width, e.height] as [number, number, number, number];
  return { left, top, right: left + width, bottom: top + height };
};

// Fields every element of the pinned @excalidraw/element carries, then the extra ones per type.
const BASE_FIELDS = [
  "id",
  "type",
  "x",
  "y",
  "width",
  "height",
  "angle",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roundness",
  "roughness",
  "opacity",
  "seed",
  "version",
  "versionNonce",
  "index",
  "isDeleted",
  "groupIds",
  "frameId",
  "boundElements",
  "updated",
  "created",
  "link",
  "locked",
];
const TYPE_FIELDS: Record<string, string[]> = {
  rectangle: [],
  ellipse: [],
  frame: ["name"],
  image: ["fileId", "status", "scale", "crop"],
  text: [
    "fontSize",
    "fontFamily",
    "baseFontSize",
    "text",
    "originalText",
    "textAlign",
    "verticalAlign",
    "containerId",
    "autoResize",
    "lineHeight",
  ],
  arrow: ["points", "startBinding", "endBinding", "startArrowhead", "endArrowhead", "elbowed"],
};

describe("shared fixture board", () => {
  test("committed files are the builder's deterministic output", () => {
    expect(serialize(buildScene())).toBe(serialize(buildScene()));
    expect(sceneText).toBe(serialize(buildScene()));
    expect(reviewText).toBe(serialize(buildReview()));
    // Small enough to read in a diff.
    expect(sceneText.length).toBeLessThan(32_000);
  });

  test("every element is complete, live and uniquely identified", () => {
    expect(scene).toMatchObject({ type: "excalidraw", version: 2 });
    expect(byId.size).toBe(scene.elements.length);
    for (const e of scene.elements) {
      const fields = TYPE_FIELDS[e.type];
      expect(fields, `unexpected type ${e.type}`).toBeDefined();
      for (const key of [...BASE_FIELDS, ...(fields ?? [])]) {
        expect(Object.hasOwn(e, key), `${e.id}.${key}`).toBe(true);
        expect(e[key], `${e.id}.${key}`).not.toBeUndefined();
      }
      expect(e.isDeleted).toBe(false);
      for (const key of ["seed", "versionNonce", "version", "updated", "created"])
        expect(Number.isSafeInteger(e[key]), `${e.id}.${key}`).toBe(true);
    }
  });

  test("text: free text and labels bound to shapes and arrows", () => {
    expect(el(ids.title)).toMatchObject({ type: "text", text: "Shared fixture board", containerId: null });
    const labels = scene.elements.filter((e) => e.type === "text" && e.containerId);
    expect(labels.map((e) => e.id)).toEqual(
      expect.arrayContaining([ids.clientLabel, ids.callLabel, ids.blockStartLabel, ids.blockEndLabel]),
    );
    for (const label of labels) {
      expect(label.originalText).toBe(label.text);
      expect(refs(el(label.containerId as string))).toContainEqual({ id: label.id, type: "text" });
    }
    expect(el(ids.callLabel).containerId).toBe(ids.call);
  });

  test("bound arrows: bindings and boundElements agree in both directions", () => {
    const call = el(ids.call);
    expect(call.startBinding).toMatchObject({ elementId: ids.client, mode: "orbit" });
    expect(call.endBinding).toMatchObject({ elementId: ids.server, mode: "orbit" });
    for (const shape of [ids.client, ids.server])
      expect(refs(el(shape))).toContainEqual({ id: ids.call, type: "arrow" });

    const arrows = scene.elements.filter((e) => e.type === "arrow");
    expect(arrows.length).toBeGreaterThanOrEqual(2);
    for (const arrow of arrows) {
      for (const end of ["startBinding", "endBinding"]) {
        const binding = arrow[end] as Binding;
        expect(binding.fixedPoint).toHaveLength(2);
        expect(refs(el(binding.elementId))).toContainEqual({ id: arrow.id, type: "arrow" });
      }
    }
    // Every back-reference points at an arrow bound to this shape or a label contained by it.
    for (const e of scene.elements) {
      for (const ref of refs(e)) {
        const other = el(ref.id);
        expect(other.type).toBe(ref.type);
        if (ref.type === "text") expect(other.containerId).toBe(e.id);
        else
          expect([(other.startBinding as Binding).elementId, (other.endBinding as Binding).elementId]).toContain(e.id);
      }
    }
  });

  test("image: a small PNG in files", () => {
    const image = el(ids.image);
    expect(image).toMatchObject({ type: "image", fileId: ids.file, status: "saved", scale: [1, 1] });
    const file = scene.files[ids.file];
    expect(file).toMatchObject({ id: ids.file, mimeType: "image/png" });
    const png = Buffer.from(file!.dataURL.replace("data:image/png;base64,", ""), "base64");
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.toString("latin1", 12, 16)).toBe("IHDR");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2, 2]);
    expect(png.length).toBeLessThan(1024);
  });

  test("frame: children carry frameId and sit inside it", () => {
    const frame = el(ids.frame);
    expect(frame).toMatchObject({ type: "frame", name: "Request flow", frameId: null });
    const children = scene.elements.filter((e) => e.frameId === ids.frame);
    expect(children.map((e) => e.id).sort()).toEqual(
      [ids.client, ids.clientLabel, ids.server, ids.call, ids.callLabel, ids.image].sort(),
    );
    const outer = box(frame);
    for (const child of children) {
      const inner = box(child);
      expect(
        inner.left >= outer.left &&
          inner.top >= outer.top &&
          inner.right <= outer.right &&
          inner.bottom <= outer.bottom,
        child.id,
      ).toBe(true);
    }
    expect(scene.elements.some((e) => e.frameId === null && e.type !== "frame")).toBe(true);
  });

  test("layers: distinct ascending fractional indices and overlapping shapes", () => {
    const indices = scene.elements.map((e) => e.index as string);
    expect(new Set(indices).size).toBe(indices.length);
    expect([...indices].sort()).toEqual(indices);
    expect(() =>
      validateFractionalIndices(scene.elements as never, {
        shouldThrow: true,
        includeBoundTextValidation: true,
        ignoreLogs: true,
      }),
    ).not.toThrow();

    const layers = ids.layers.map(el);
    expect(layers.map((e) => e.index)).toEqual(["a8", "a8V", "a9"]);
    for (let i = 1; i < layers.length; i++) {
      const a = box(layers[i - 1]!);
      const b = box(layers[i]!);
      expect(
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
        `${layers[i]!.id} overlaps the layer below`,
      ).toBe(true);
    }
  });

  test("Mermaid block: source plus namespaced member elements", () => {
    const [block, ...rest] = readBlocks(scene.herdrDraw.blocks);
    expect(rest).toHaveLength(0);
    expect(block).toMatchObject({ id: ids.block, members: [ids.blockStart, ids.blockEnd, ids.blockEdge] });
    expect(block!.source).toStartWith("flowchart");
    for (const member of block!.members) expect(byId.has(member), member).toBe(true);
    expect(el(ids.blockEdge)).toMatchObject({
      startBinding: { elementId: ids.blockStart },
      endBinding: { elementId: ids.blockEnd },
    });
  });

  test("comment threads: valid review JSON anchored to fixture elements", () => {
    const review = readReview(reviewText);
    expect(review.threads.map((t) => [t.id, t.resolved])).toEqual([
      [ids.threadOpen, false],
      [ids.threadResolved, true],
    ]);
    const open = review.threads[0]!;
    expect(open.ids).toEqual([ids.call, ids.client]);
    expect(open.messages).toHaveLength(2);
    expect(open.messages[1]).toMatchObject({ links: [ids.server], edited: expect.any(Number) });
    for (const thread of review.threads) {
      for (const id of [...thread.ids, ...thread.messages.flatMap((m) => m.links)]) {
        expect(byId.has(id), id).toBe(true);
        expect(review.labels[id], id).toBeString();
      }
    }
  });
});

describe("shared fixture board through the persistence path", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  test("BoardSaver loads it, the board store accepts it, and a save round-trips", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-board-"));
    dirs.push(dir);
    fs.copyFileSync(SCENE_PATH, path.join(dir, `${FIXTURE_BOARD}.excalidraw`));
    const saver = new BoardSaver(dir, (msg) => {
      throw new Error(msg);
    });

    const loaded = saver.load(FIXTURE_BOARD);
    if (!loaded) throw new Error("fixture did not load");
    expect(loaded.elements.map((e) => e.id)).toEqual(scene.elements.map((e) => e.id));
    expect(loaded.blocks).toEqual(scene.herdrDraw.blocks);
    expect(loaded.extras.files).toEqual(scene.files);
    expect(attachment(loaded.elements.find((e) => e.id === ids.image)!)).toEqual(scene.files[ids.file]!);
    expect(saver.list(new Set())).toEqual([{ id: FIXTURE_BOARD, elements: scene.elements.length, viewers: 0 }]);

    const board = new Board(undefined, undefined, loaded);
    expect(board.list().map((e) => e.id)).toEqual(scene.elements.map((e) => e.id));
    expect(board.get(ids.call)).toMatchObject({ startBinding: { elementId: ids.client } });
    expect(
      board
        .blockElements(board.block(ids.block))
        .map((e) => e.id)
        .sort(),
    ).toEqual([ids.blockStart, ids.blockStartLabel, ids.blockEnd, ids.blockEndLabel, ids.blockEdge].sort());

    saver.write(FIXTURE_BOARD, board.list(), [...board.blocks.values()], { extras: loaded.extras });
    const reloaded = saver.load(FIXTURE_BOARD);
    expect(reloaded?.elements).toEqual(loaded.elements);
    expect(reloaded?.blocks).toEqual(loaded.blocks);
  });

  test("the review JSON round-trips through the sharing store", () => {
    const store = openStore(":memory:");
    try {
      expect(store.write(FIXTURE_BOARD, 0, reviewText)).toBe(true);
      const row = store.read(FIXTURE_BOARD);
      expect(row.version).toBe(1);
      expect(readReview(row.value)).toEqual(buildReview());
    } finally {
      store.close();
    }
  });
});
