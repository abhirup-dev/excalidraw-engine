// Source of the shared fixture board. `bun test/fixtures/base.ts` rewrites base.excalidraw and base.review.json;
// test/fixture-board.test.ts fails when the committed files drift from this builder. See README.md for the map.
//
// Every element is a complete Excalidraw element as the pinned @excalidraw/element types it (bindings carry
// `fixedPoint` and `mode`, elements carry `created`). Nothing here is random or reads the clock: seeds and
// nonces are hashes of the id, and every timestamp is FIXTURE_TIME.

import fs from "node:fs";
import path from "node:path";
import type { Review } from "../../client/annotations/model.ts";
import type { DiagramBlock } from "../../src/board/store.ts";
import { canonicalizeKeys, fnv1a } from "../../src/board/upstream/core/expand-elements.js";

/** 2025-12-07T00:00:00Z. Used for `updated`, `created`, file and comment timestamps. */
export const FIXTURE_TIME = 1765065600000;
export const FIXTURE_BOARD = "fixture-base";
export const FIXTURE_DIR = import.meta.dir;
export const SCENE_PATH = path.join(FIXTURE_DIR, "base.excalidraw");
export const REVIEW_PATH = path.join(FIXTURE_DIR, "base.review.json");

/** Element and file ids, so tests name features instead of repeating strings. */
export const ids = {
  frame: "frame",
  client: "box-client",
  clientLabel: "box-client-label",
  server: "box-server",
  call: "arrow-call",
  callLabel: "arrow-call-label",
  image: "image-logo",
  title: "text-title",
  layers: ["layer-back", "layer-middle", "layer-front"],
  file: "file-logo-png",
  block: "flow",
  blockStart: "flow:anchor:flowchart:A",
  blockStartLabel: "flow:anchor:flowchart:A:label",
  blockEnd: "flow:anchor:flowchart:B",
  blockEndLabel: "flow:anchor:flowchart:B:label",
  blockEdge: "flow:part:edge-A-B",
  threadOpen: "thread-call-direction",
  threadResolved: "thread-layer-colour",
} as const;

/** A 2x2 RGB PNG (79 bytes). */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mN4YGgoWXiIQX+ey4ceBgAkAAUcxYLIPAAAAABJRU5ErkJggg==";

const MERMAID_SOURCE = "flowchart LR\n  A[Start] --> B[End]";

type Element = Record<string, unknown> & { id: string; type: string };

const hash = (key: string) => (fnv1a(key) % 2147483646) + 1;

function base(id: string, type: string, index: string, props: Record<string, unknown>): Element {
  return {
    id,
    type,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    roundness: null,
    seed: hash(`${id}:seed`),
    version: 1,
    versionNonce: hash(`${id}:nonce`),
    index,
    isDeleted: false,
    groupIds: [],
    frameId: null,
    boundElements: null,
    updated: FIXTURE_TIME,
    created: FIXTURE_TIME,
    link: null,
    locked: false,
    ...props,
  };
}

function text(id: string, index: string, value: string, props: Record<string, unknown>): Element {
  const fontSize = (props.fontSize as number | undefined) ?? 20;
  return base(id, "text", index, {
    width: Math.ceil(value.length * fontSize * 0.55),
    height: fontSize * 1.25,
    fontSize,
    fontFamily: 5,
    baseFontSize: null,
    text: value,
    originalText: value,
    textAlign: "left",
    verticalAlign: "top",
    containerId: null,
    autoResize: true,
    lineHeight: 1.25,
    ...props,
  });
}

/** A label centred in its container, the way Excalidraw lays out bound text. */
function label(id: string, index: string, value: string, container: Element, props: Record<string, unknown> = {}) {
  const fontSize = (props.fontSize as number | undefined) ?? 20;
  const width = Math.ceil(value.length * fontSize * 0.55);
  const height = fontSize * 1.25;
  const [cx, cy] =
    container.type === "arrow"
      ? [(container.x as number) + (container.width as number) / 2, container.y as number]
      : [
          (container.x as number) + (container.width as number) / 2,
          (container.y as number) + (container.height as number) / 2,
        ];
  return text(id, index, value, {
    x: cx - width / 2,
    y: cy - height / 2,
    textAlign: "center",
    verticalAlign: "middle",
    containerId: container.id,
    frameId: container.frameId,
    ...props,
  });
}

function arrow(
  id: string,
  index: string,
  from: Element,
  to: Element,
  [x, y]: [number, number],
  [dx, dy]: [number, number],
  props: Record<string, unknown> = {},
): Element {
  return base(id, "arrow", index, {
    x,
    y,
    width: Math.abs(dx),
    height: Math.abs(dy),
    roundness: { type: 2 },
    points: [
      [0, 0],
      [dx, dy],
    ],
    startBinding: { elementId: from.id, fixedPoint: [1, 0.5], mode: "orbit" },
    endBinding: { elementId: to.id, fixedPoint: [0, 0.5], mode: "orbit" },
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
    ...props,
  });
}

const bound = (...refs: [type: "arrow" | "text", id: string][]) => refs.map(([type, id]) => ({ id, type }));

export interface FixtureScene {
  readonly type: "excalidraw";
  readonly version: 2;
  readonly source: string;
  readonly elements: Element[];
  readonly appState: Record<string, unknown>;
  readonly files: Record<string, { id: string; mimeType: string; dataURL: string; created: number }>;
  readonly herdrDraw: { readonly blocks: DiagramBlock[] };
}

export function buildScene(): FixtureScene {
  const frame = base(ids.frame, "frame", "a0", { x: 0, y: 0, width: 560, height: 340, name: "Request flow" });
  const inFrame = { frameId: frame.id };

  // Bound arrow: client -> server, both shapes list the arrow, the arrow carries a label.
  const client = base(ids.client, "rectangle", "a1", {
    ...inFrame,
    x: 40,
    y: 60,
    width: 160,
    height: 80,
    backgroundColor: "#a5d8ff",
    roundness: { type: 3 },
    version: 3,
    boundElements: bound(["text", ids.clientLabel], ["arrow", ids.call]),
  });
  const clientLabel = label(ids.clientLabel, "a2", "Client", client);
  const server = base(ids.server, "ellipse", "a3", {
    ...inFrame,
    x: 360,
    y: 60,
    width: 160,
    height: 80,
    backgroundColor: "#b2f2bb",
    roundness: { type: 2 },
    version: 2,
    boundElements: bound(["arrow", ids.call]),
  });
  const call = arrow(ids.call, "a4", client, server, [205, 100], [150, 0], {
    ...inFrame,
    version: 4,
    boundElements: bound(["text", ids.callLabel]),
  });
  const callLabel = label(ids.callLabel, "a5", "calls", call, { fontSize: 16 });

  const image = base(ids.image, "image", "a6", {
    ...inFrame,
    x: 360,
    y: 200,
    width: 64,
    height: 64,
    fileId: ids.file,
    status: "saved",
    scale: [1, 1],
    crop: null,
  });

  const title = text(ids.title, "a7", "Shared fixture board", { x: 0, y: 370, fontSize: 28 });

  // Overlapping layers. The middle key sits between its neighbours, so one index is truly fractional.
  const layerKeys = ["a8", "a8V", "a9"];
  const layerColours = ["#ffc9c9", "#ffec99", "#d0bfff"];
  const layers = ids.layers.map((id, i) =>
    base(id, "rectangle", layerKeys[i]!, {
      x: 640 + i * 40,
      y: 20 + i * 30,
      width: 140,
      height: 90,
      backgroundColor: layerColours[i],
      fillStyle: "solid",
      roundness: { type: 3 },
    }),
  );

  // Mermaid block: geometry compiled from MERMAID_SOURCE, ids namespaced by the block id.
  const start = base(ids.blockStart, "rectangle", "aA", {
    x: 640,
    y: 220,
    width: 120,
    height: 50,
    roundness: { type: 3 },
    boundElements: bound(["text", ids.blockStartLabel], ["arrow", ids.blockEdge]),
  });
  const startLabel = label(ids.blockStartLabel, "aB", "Start", start);
  const end = base(ids.blockEnd, "rectangle", "aC", {
    x: 840,
    y: 220,
    width: 120,
    height: 50,
    roundness: { type: 3 },
    boundElements: bound(["text", ids.blockEndLabel], ["arrow", ids.blockEdge]),
  });
  const endLabel = label(ids.blockEndLabel, "aD", "End", end);
  const edge = arrow(ids.blockEdge, "aE", start, end, [765, 245], [70, 0]);

  const elements = [
    frame,
    client,
    clientLabel,
    server,
    call,
    callLabel,
    image,
    title,
    ...layers,
    start,
    startLabel,
    end,
    endLabel,
    edge,
  ];

  return {
    type: "excalidraw",
    version: 2,
    source: "agent-boards-fixture",
    elements: canonicalizeKeys(elements) as Element[],
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    files: {
      [ids.file]: {
        id: ids.file,
        mimeType: "image/png",
        dataURL: `data:image/png;base64,${PNG_BASE64}`,
        created: FIXTURE_TIME,
      },
    },
    herdrDraw: {
      blocks: [
        {
          id: ids.block,
          source: MERMAID_SOURCE,
          x: 640,
          y: 220,
          members: [ids.blockStart, ids.blockEnd, ids.blockEdge],
        },
      ],
    },
  };
}

/** The comment threads as client/annotations stores them (one `reviews.value` row in the sharing store). */
export function buildReview(): Review {
  const minute = 60_000;
  return {
    threads: [
      {
        id: ids.threadOpen,
        ids: [ids.call, ids.client],
        resolved: false,
        created: FIXTURE_TIME,
        messages: [
          { id: "msg-1", text: "Should this arrow point back to the client?", created: FIXTURE_TIME, links: [] },
          {
            id: "msg-2",
            text: "No. The client calls the server; replies are implicit.",
            created: FIXTURE_TIME + minute,
            edited: FIXTURE_TIME + 2 * minute,
            links: [ids.server],
          },
        ],
      },
      {
        id: ids.threadResolved,
        ids: [ids.layers[1]],
        resolved: true,
        created: FIXTURE_TIME + 3 * minute,
        messages: [
          { id: "msg-3", text: "Middle layer colour is fine.", created: FIXTURE_TIME + 3 * minute, links: [] },
        ],
      },
    ],
    labels: {
      [ids.call]: "calls",
      [ids.client]: "Client",
      [ids.server]: "ellipse · server",
      [ids.layers[1]]: "rectangle · middle",
    },
  };
}

export const serialize = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

if (import.meta.main) {
  fs.writeFileSync(SCENE_PATH, serialize(buildScene()));
  fs.writeFileSync(REVIEW_PATH, serialize(buildReview()));
  console.log(`wrote ${SCENE_PATH} and ${REVIEW_PATH}`);
}
