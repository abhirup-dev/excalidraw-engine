import { describe, expect, test } from "bun:test";
import { compileMermaidBlock } from "../src/board/mermaid-block.ts";
import { withPaints } from "../src/board/paints.ts";
import { prepare, render } from "../src/board/render.ts";
import { sceneFile } from "../src/board/scene-file.ts";
import { isCanvasElement, type LinearElement } from "../src/canvas/types.ts";
import { MAX_BLOCK_SOURCE } from "../src/protocol/blocks.ts";
import { paintedScene } from "./support/scene.ts";

async function prepareCanvas(elements: readonly object[]) {
  return ((await prepare(elements)) as { type: string }[]).filter(isCanvasElement);
}

describe("Mermaid blocks", () => {
  test("namespaces parallel flowchart arrows without losing either binding or label", async () => {
    const source = "flowchart LR\nA[API] -->|fetch| B[DB]\nA -->|store| B";
    const elements = await compileMermaidBlock(source, "request");
    expect(new Set(elements.map((element) => element.id)).size).toBe(elements.length);
    const live = await prepareCanvas(elements);
    const arrows = live.filter((element): element is LinearElement => element.type === "arrow");
    expect(arrows).toHaveLength(2);
    for (const arrow of arrows) {
      expect(arrow.startBinding?.elementId).toBe("request:anchor:flowchart:A");
      expect(arrow.endBinding?.elementId).toBe("request:anchor:flowchart:B");
    }
    expect(live.filter((element) => element.type === "text").map((element) => element.text)).toEqual(
      expect.arrayContaining(["fetch", "store", "API", "DB"]),
    );
  });

  test("keeps participant identity when inserting a message", async () => {
    const initial = "sequenceDiagram\nparticipant A as API\nparticipant B as Auth\nA->>B: Validate\nB-->>A: OK";
    const updated = initial.replace("B-->>A", "A->>B: Log login event\nB-->>A");
    const before = await compileMermaidBlock(initial, "auth");
    const after = await compileMermaidBlock(updated, "auth");
    const anchors = (elements: typeof before) => elements.filter((e) => e.type === "rectangle").map((e) => e.id);
    expect(anchors(after)).toEqual(anchors(before));
    const live = await prepareCanvas(after);
    const message = live.find((e) => e.type === "text" && e.text === "OK");
    const arrow = live.find(
      (e) => e.type === "arrow" && message?.groupIds[0] && e.groupIds.includes(message.groupIds[0]),
    );
    expect(message!.y + message!.height).toBeLessThan(arrow!.y);
    const login = live.find((e) => e.type === "text" && e.text === "Log login event")!;
    const shaft = live.find((e) => e.type === "arrow" && login.groupIds[0] && e.groupIds.includes(login.groupIds[0]))!;
    expect(shaft.y - login.y - login.height).toBeGreaterThanOrEqual(12);
  });

  test("retains native wrapping for multiline sequence messages", async () => {
    const text = "Validate<br/>token";
    const parts = await compileMermaidBlock(`sequenceDiagram\nA->>B: ${text}`, "long");
    const live = await prepareCanvas(parts);
    expect(live.some((e) => e.type === "text" && e.originalText === "Validate\ntoken" && e.containerId)).toBe(true);
  });

  test("converts Gantt tasks to native bars and visible labels", async () => {
    const elements = await compileMermaidBlock(
      "gantt\n  dateFormat YYYY-MM-DD\n  section Release\n  Build :build, 2026-11-20, 2d\n  Ship :ship, after build, 1d",
      "release",
    );
    const live = await prepareCanvas(elements);
    expect(live.some((e) => e.type === "rectangle" && e.width > 0)).toBe(true);
    expect(live.filter((element) => element.type === "text").map((element) => element.text)).toEqual(
      expect.arrayContaining(["Build", "Ship"]),
    );
  });

  test("creates native Sankey nodes and filled ribbon paints", async () => {
    const elements = await compileMermaidBlock("sankey-beta\nAPI,Cache,60\nAPI,DB,40\nDB,Disk,20", "traffic");
    for (const scene of [await paintedScene(elements), sceneFile(elements).elements]) {
      const paths = scene.filter((e) => "type" in e && e.type === "line");
      expect(paths).toHaveLength(3);
      for (const path of paths) expect(path).toMatchObject({ polygon: true });
    }
    const live = withPaints(await prepareCanvas(elements));
    expect(live.find((e) => e.id === "traffic:anchor:sankey:API")?.type).toBe("rectangle");
    const ribbons = live.filter((e): e is LinearElement => e.type === "line");
    expect(ribbons).toHaveLength(3);
    for (const ribbon of ribbons) {
      expect(ribbon.points[0]).toEqual(ribbon.points.at(-1));
      expect(ribbon.strokeColor).toBe(ribbon.backgroundColor);
      expect(ribbon.paints?.map((paint) => paint.kind)).toEqual(["fill", "stroke"]);
    }
    expect(live.find((e) => e.type === "text" && e.text === "Cache 60")).toMatchObject({ fontSize: 16 });
    expect(live.filter((e) => e.type === "rectangle").every((e) => e.strokeColor === "transparent")).toBe(true);
  });
});

describe("Mermaid charts", () => {
  test("keeps native pie slices closed, including a full circle", async () => {
    for (const count of [1, 2]) {
      const source = `pie showData\n title Traffic\n "API" : 42${count === 2 ? '\n "DB" : 58' : ""}`;
      const elements = await compileMermaidBlock(source, "chart");
      const live = withPaints(await prepareCanvas(elements));
      const exported = await render(elements, { format: "svg" });
      expect(exported.height).toBeGreaterThan(240);
      const slices = live.filter((e): e is LinearElement => e.type === "line");
      expect(slices).toHaveLength(count);
      for (const slice of slices) {
        expect(slice.opacity).toBe(55);
        expect(slice.points[0]).toEqual(slice.points.at(-1));
        expect(slice.paints?.map((p) => p.kind)).toContain("fill");
      }
      expect(live.filter((e) => e.type === "text").map((e) => e.text)).toEqual(
        expect.arrayContaining(["Traffic", "API [42]", count === 1 ? "100%" : "42%"]),
      );
      expect((await paintedScene(elements)).filter((e) => "polygon" in e && e.polygon)).toHaveLength(count);
    }
  });

  test("keeps mindmap branch shapes and labels together with separate curves", async () => {
    const elements = await compileMermaidBlock(
      "mindmap\n  root((Start))\n    a[First]\n      Leaf\n    b{{Last}}",
      "tree",
    );
    const live = await prepareCanvas(elements);
    const node = live.find((e) => e.id === "tree:anchor:mindmap:a");
    expect(node?.type).toBe("rectangle");
    expect(live.find((e) => e.type === "text" && e.text === "First")?.groupIds).toEqual(node?.groupIds);
    expect(live.find((e) => e.id === "tree:anchor:mindmap:root")?.type).toBe("ellipse");
    expect(live.filter((e) => e.type === "line")).toHaveLength(4);
    expect(elements.filter((e) => e.polygon)).toHaveLength(1);
  });

  test("keeps XY bars, series, points and rotated axis title editable", async () => {
    const source =
      'xychart-beta\n title "Usage"\n x-axis [Mon, Tue, Wed]\n y-axis "Users" 0 --> 100\n bar [10, 20, 30]\n line [40, 60, 50]';
    const live = await prepareCanvas(await compileMermaidBlock(source, "stats"));
    const bars = live.filter((e) => e.type === "rectangle");
    expect(bars).toHaveLength(3);
    expect(bars[2]?.height).toBeCloseTo(3 * (bars[0]?.height ?? 0), 1);
    expect(live.filter((e) => e.type === "ellipse")).toHaveLength(3);
    expect(live.filter((e) => e.type === "line" && e.points.length === 3)).toHaveLength(1);
    expect(live.find((e) => e.type === "text" && e.text === "Users")?.angle).toBeCloseTo(-Math.PI / 2);
    expect(live.every((e) => e.x >= 0 && e.y >= 0)).toBe(true);
  });

  test("reports invalid syntax, circular flows, zero totals and oversized source", async () => {
    await expect(compileMermaidBlock("sequenceDiagram\nA ! B: nope", "bad")).rejects.toThrow("Parse error");
    await expect(compileMermaidBlock("sankey-beta\nA,B,3\nB,A,2", "bad")).rejects.toThrow("circular");
    await expect(compileMermaidBlock("sankey-beta\nA,B,-2", "bad")).rejects.toThrow("non-negative");
    await expect(compileMermaidBlock('pie\n"A" : 0', "pie")).rejects.toThrow("positive total");
    await expect(compileMermaidBlock("A".repeat(MAX_BLOCK_SOURCE + 1), "large")).rejects.toThrow("exceeds");
  });
});
