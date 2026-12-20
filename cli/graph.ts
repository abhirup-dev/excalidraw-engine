import type { Thread } from "../src/protocol/comments.ts";
type Node = {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  name?: string;
  label?: { text?: string };
  frameId?: string;
  start?: { id?: string };
  end?: { id?: string };
  startBinding?: { elementId?: string };
  endBinding?: { elementId?: string };
};
type Graph = {
  board: string;
  rev: number;
  epoch?: string;
  canonicalCount?: number;
  elements: Node[];
  comments: Thread[];
  blocks: { id: string; members: string[] }[];
  warnings?: string[];
  lastHumanEdit?: number;
};

// Uniform scalar columns let TOON emit one line per element. Keep the JSON contract unchanged.
export function graphSummary(graph: Graph, command: string) {
  const { board, rev, elements, comments, blocks, lastHumanEdit } = graph;
  const clip = (s = "") => (s.length > 100 ? s.slice(0, 97) + "…" : s);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    board,
    rev,
    epoch: graph.epoch,
    total: elements.length,
    canonicalIncludingLabels: graph.canonicalCount,
    ...(lastHumanEdit ? { lastHumanEdit } : {}),
    elements: elements.slice(0, 50).map((e) => ({
      id: e.id,
      type: e.type,
      label: clip(e.label?.text ?? e.text ?? e.name),
      x: round(e.x),
      y: round(e.y),
      width: round(e.width),
      height: round(e.height),
      start: e.start?.id ?? e.startBinding?.elementId ?? "",
      end: e.end?.id ?? e.endBinding?.elementId ?? "",
      frame: e.frameId ?? "",
    })),
    ...(blocks.length
      ? { blockCount: blocks.length, blocks: blocks.slice(0, 10).map((b) => ({ id: b.id, members: b.members.length })) }
      : {}),
    ...(graph.warnings?.length ? { warningCount: graph.warnings.length, warnings: graph.warnings.slice(0, 10) } : {}),
    unresolved: comments.length,
    ...(comments.length
      ? {
          comments: comments.slice(0, 8).map((c) => ({
            id: c.id,
            on: clip(c.ids.slice(0, 8).join(" ")),
            messages: c.messages.length,
            latest: clip(c.messages.at(-1)?.text),
          })),
        }
      : {}),
    help: [command + " --full"],
  };
}
