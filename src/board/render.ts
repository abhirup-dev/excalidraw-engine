// The Excalidraw SDK, headless: scene preparation (shorthand -> full elements), screenshots and Mermaid
// conversion. All of it runs in the render worker (render-worker.ts), loaded once per process and shared by
// every board, behind a FIFO queue with a per-job timeout (render-pool.ts). Inputs and results are plain JSON.

import { isCanvasElement } from "../canvas/types.ts";
import { labelWarnings } from "./layout.ts";
import type { MermaidOptions, Skeleton } from "./mermaid-convert.ts";
import { RenderPool } from "./render-pool.ts";
import { settings } from "../config.ts";
import type { RenderOptions, RenderResult } from "./upstream/core/render/index.js";

let pool: RenderPool | undefined;

/** The process-wide render worker pool. `AGENT_BOARDS_RENDER_TIMEOUT_MS` overrides the 30 s job timeout. */
export function renderPool(): RenderPool {
  const timeoutMs = Number(settings.renderTimeoutMs);
  pool ??= new RenderPool(timeoutMs > 0 ? { timeoutMs } : {});
  return pool;
}

/** Swap the process-wide pool (tests); the old one is closed. */
export function setRenderPool(next: RenderPool): void {
  pool?.close();
  pool = next;
}

/** Elements as the canvas shows them: shorthand expanded, labels bound, arrows bound, restored. */
export const prepare = (elements: readonly object[]): Promise<Record<string, unknown>[]> =>
  renderPool().run("prepare", elements);

/** A PNG (base64) or SVG of the elements. */
export const render = async (
  elements: readonly object[],
  options: RenderOptions,
  files: Record<string, unknown> = {},
): Promise<RenderResult> => {
  const result = await renderPool().run<RenderResult>("render", elements, options, files);
  // Upstream's font fallback also covers symbols such as ⋮, regardless of script.
  result.warnings = result.warnings.map((w) => w.replace(/^non-Latin text detected: /, ""));
  return result;
};

/** Mermaid source of a detected diagram type, as Excalidraw skeletons with the converter's own ids. */
export const convertMermaid = (source: string, type: string, options: MermaidOptions = {}): Promise<Skeleton[]> =>
  renderPool().run("mermaid", source, type, options);

/** Additive CLI diagnostics, omitted when no arrow label needs more room. */
export async function renderingWarnings(elements: readonly object[]): Promise<{ warnings?: string[] }> {
  const live = await prepare(elements);
  const warnings = labelWarnings((live as { type: string }[]).filter(isCanvasElement));
  return warnings.length ? { warnings } : {};
}
