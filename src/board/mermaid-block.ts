import { detectType } from "pele/lazy";
import type { Point } from "../canvas/types.ts";
import { MAX_BLOCK_SOURCE } from "../protocol/blocks.ts";
import { MAX_ELEMENTS, type MermaidOptions, type Skeleton } from "./mermaid-convert.ts";
import { convertMermaid } from "./render.ts";
import { RenderPoolError } from "./render-pool.ts";
import { type BoardElement, BoardError } from "./store.ts";

const hasStableNodeIds = new Set(["flowchart", "swimlane", "sequence", "class", "state", "sankey", "mindmap"]);

/** Compile Mermaid geometry with a local origin. Only source-backed node ids survive regeneration. */
export async function compileMermaidBlock(
  source: string,
  blockId: string,
  { elbow, fontSize }: { elbow?: boolean; fontSize?: number } = {},
): Promise<BoardElement[]> {
  if (typeof source !== "string" || !source.trim()) throw new BoardError("Mermaid source is required");
  if (source.length > MAX_BLOCK_SOURCE) throw new BoardError(`Mermaid source exceeds ${MAX_BLOCK_SOURCE} characters`);
  const type = detectType(source);
  if (!type) throw new BoardError("Unrecognized Mermaid diagram type");
  try {
    const options: MermaidOptions = {
      ...(elbow === undefined ? {} : { elbow }),
      ...(fontSize === undefined ? {} : { fontSize }),
    };
    const elements = await convertMermaid(source, type, options);
    if (elements.length === 0) throw new BoardError("Mermaid source produced an empty diagram");
    if (elements.length > MAX_ELEMENTS) throw new BoardError(`Diagram exceeds ${MAX_ELEMENTS} canvas elements`);
    return localElements(elements, blockId, type);
  } catch (error) {
    if (error instanceof BoardError || error instanceof RenderPoolError) throw error;
    throw new BoardError(
      `Could not convert Mermaid ${type}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function localElements(elements: Skeleton[], blockId: string, diagramType: string): BoardElement[] {
  const counts = new Map<string, number>();
  for (const { id } of elements) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  const refs = new Map<string, string>();
  const groups = new Map<string, string>();
  const identified = elements.map((element) => {
    const { id, type } = element;
    const unique = id !== undefined && counts.get(id) === 1;
    const node = type === "rectangle" || type === "diamond" || type === "ellipse";
    const next =
      hasStableNodeIds.has(diagramType) && unique && node
        ? `${blockId}:anchor:${diagramType}:${encodeURIComponent(id)}`
        : `${blockId}:part:${crypto.randomUUID()}`;
    if (unique) refs.set(id, next);
    return { element, id: next };
  });
  const groupIds = (value: unknown) =>
    Array.isArray(value)
      ? value.map((group: string) => {
          const id = groups.get(group) ?? `${blockId}:group:${groups.size}`;
          groups.set(group, id);
          return id;
        })
      : [];
  const min = (axis: "x" | "y", index: 0 | 1) =>
    Math.min(
      ...elements.map((e) => {
        const points = Array.isArray(e.points) ? (e.points as Point[]) : [];
        return e[axis] + Math.min(0, ...points.map((p) => p[index]));
      }),
    );
  const left = min("x", 0);
  const top = min("y", 1);
  const end = (value: unknown) => {
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") return undefined;
    const id = refs.get(value.id);
    return id ? { ...value, id } : undefined;
  };
  return identified.map(({ element: e, id }) => {
    const label = e.label as Record<string, unknown> | undefined;
    return {
      ...e,
      id,
      x: e.x - left,
      y: e.y - top,
      groupIds: groupIds(e.groupIds),
      ...(label ? { label: { ...label, id: `${id}:label`, groupIds: groupIds(label.groupIds) } } : {}),
      ...(e.type === "arrow" ? { start: end(e.start), end: end(e.end) } : {}),
    };
  });
}
