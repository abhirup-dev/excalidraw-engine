// A board as a .excalidraw file: what `export` prints and what the sidecar saves in the background. `import` reads
// it back, and excalidraw.com opens it.

import { layerOrder } from "./order.ts";
import type { DiagramBlock } from "./store.ts";
import { canonicalizeKeys, expandElementsForExport } from "./upstream/core/expand-elements.js";

export interface SceneFile {
  readonly type: "excalidraw";
  readonly version: 2;
  readonly source: string;
  readonly elements: readonly object[];
  readonly appState: object;
  readonly herdrDraw?: { readonly blocks: readonly DiagramBlock[] };
}

export function sceneFile(elements: readonly object[], blocks: readonly DiagramBlock[] = []): SceneFile {
  return {
    type: "excalidraw",
    version: 2,
    source: "herdr-draw",
    elements: canonicalizeKeys(
      layerOrder(expandElementsForExport(elements as never, { deterministic: true }) as { id: string }[]),
    ) as object[],
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    ...(blocks.length ? { herdrDraw: { blocks } } : {}),
  };
}
