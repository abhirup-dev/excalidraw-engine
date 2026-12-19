import { prepareElements } from "../../src/board/editor-scene.ts";
import { layerOrder } from "../../src/board/order.ts";
import { withPaints } from "../../src/board/paints.ts";
import { type CanvasElement, isCanvasElement } from "../../src/canvas/types.ts";

/** What a mod would draw for these raw elements, prepared together in one go (a test helper, not the live path). */
export async function paintedScene(raw: readonly object[]): Promise<CanvasElement[]> {
  const prepared: { type: string; isDeleted?: boolean }[] = layerOrder(
    await prepareElements(raw as readonly ({ id: string } & Record<string, unknown>)[]),
  );
  return withPaints(prepared.filter(isCanvasElement));
}
