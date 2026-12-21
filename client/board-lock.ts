import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

/**
 * Local interaction lock. The host controls viewModeEnabled so remote edits
 * still arrive. Interpret Excalidraw's tool pin (padlock or Q) as pan mode.
 */
export function bindBoardLock(api: ExcalidrawImperativeAPI, locked: boolean, lock: () => void) {
  api.setActiveTool({ type: locked ? "hand" : "selection", locked: false });
  if (locked) return;
  return api.onStateChange(["activeTool"], () => {
    if (api.getAppState().activeTool.locked) lock();
  });
}
