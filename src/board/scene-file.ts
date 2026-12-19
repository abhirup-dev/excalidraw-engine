// A board as a .excalidraw file: what `export` prints and what the sidecar saves in the background. `import` reads
// it back, and excalidraw.com opens it.

import { collectFiles, portable } from "../core/media.ts";
import { layerOrder } from "./order.ts";
import type { SceneFile } from "../core/export.ts";
import type { DiagramBlock } from "./store.ts";
import { canonicalizeKeys, expandElementsForExport } from "./upstream/core/expand-elements.js";

export type { SceneFile };

export function sceneFile(elements: readonly object[], blocks: readonly DiagramBlock[] = []): SceneFile {
  const files = collectFiles(elements);
  return {
    ...(Object.keys(files).length ? { files } : {}),
    type: "excalidraw",
    version: 2,
    source: "herdr-draw",
    elements: canonicalizeKeys(
      layerOrder(expandElementsForExport(elements.map(portable) as never, { deterministic: true }) as { id: string }[]),
    ) as object[],
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    ...(blocks.length ? { herdrDraw: { blocks } } : {}),
  };
}
