// Compatibility for existing token links only. Direct engine pages use web-board.ts.
import { startSync } from "../client/sync.js";
import { restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
export function connectGateway(
  api: ExcalidrawImperativeAPI,
  board: string,
  socketUrl: string,
  token: string,
  fit: () => void,
  authenticate: (ws: WebSocket) => void,
  onControl: (data: any) => void,
  onStatus: (s: any) => void,
) {
  startSync({
    viewer: "mobile",
    getEditor: () => ({
      _api: api,
      getElementsIncludingDeleted: () => api.getSceneElementsIncludingDeleted(),
      replaceAllElements: (elements: Parameters<typeof restoreElements>[0], options: object) =>
        api.updateScene({
          elements: restoreElements(elements, null, { repairBindings: true }),
          ...options,
        }),
      zoomToFit: fit,
    }),
    url: socketUrl,
    board,
    allowedBoards: [board],
    badge: false,
    authenticate(ws: WebSocket) {
      authenticate(ws);
      ws.send(JSON.stringify({ token }));
    },
    onControl,
    onStatus,
  });
}
