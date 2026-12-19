import { browserCamera } from "../../../client/browser-camera.js";
import { parseBoardPath } from "../../../client/board-address.ts";
import { browserSession } from "../../../client/browser-session.ts";
import { ExcalidrawBinding, httpFiles, type EditorApi } from "../../../client/excalidraw-binding.ts";
import type { SessionStatus } from "../../../client/session.ts";
import { version } from "../../../package.json";

// Opaque srcdoc frames have no durable storage. Keep the snapshot and open
// editing on the board's own origin, where the engine can recover drafts.
export function connect(raw: string, api: EditorApi, fit: () => void, onStatus: (s: SessionStatus) => void) {
  const state = document.getElementById("state")!;
  const link = parseBoardPath(raw);
  if (!link) {
    state.textContent = "Invitation expired";
    return;
  }
  if (window.origin !== new URL(link.url).origin) {
    const open = document.createElement("a");
    open.href = link.url;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.textContent = "Open live board ↗";
    state.replaceChildren(open);
    return;
  }
  const url = new URL("/v2", link.url).href.replace(/^http/, "ws");
  const notice = (s: string) => {
    state.textContent = s;
  };
  const binding = new ExcalidrawBinding({ editor: api, files: httpFiles(url, link.board), onError: notice });
  const camera = browserCamera(api);
  const session = browserSession({
    url,
    board: link.board,
    kind: "web",
    version,
    binding,
    notice,
    fit: () => requestAnimationFrame(fit),
    onMessage(msg) {
      if (msg.type === "camera") camera.move(msg);
    },
    onStatus(s) {
      onStatus(s);
      document.getElementById("mount")!.inert = s.rev === null || ["read-only", "incompatible"].includes(s.state);
      if (s.storageError) notice(s.storageError);
    },
  });
  window.addEventListener(
    "pagehide",
    () => {
      camera.stop();
      session.stop();
    },
    { once: true },
  );
  Object.assign(window, { agentBoardSync: session });
}
