import "./boot";
import React from "react";
import { createRoot } from "react-dom/client";
import { connectBoard } from "../client/web-board";
import { editingBlocked } from "../client/browser-session";
import { Excalidraw, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import { fitController, visibleOffsets } from "../client/fit";

const mount = document.getElementById("mount")!;
const initial = JSON.parse(document.getElementById("scene")!.textContent!);
function ready(api: ExcalidrawImperativeAPI) {
  const controller = fitController(api, () => visibleOffsets(api, mount), () => false);
  document.getElementById("fit")!.onclick = controller.fit;
  document.getElementById("save")!.onclick = () => {
    const scene = serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([scene], { type: "application/json" }));
    link.download = document.title + ".excalidraw";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  };
  const label = document.getElementById("state")!;
  if (initial.live) {
    const { socketUrl, board, key } = initial.live;
    const local = document.getElementById("local")!;
    mount.inert = true;
    const connection = connectBoard({
      api, board, socketUrl, inline: key, restoreElements, version: "inline",
      fit: controller.fit,
      offsets: () => visibleOffsets(api, mount),
      loading: Promise.resolve(undefined),
      notice(message) { label.textContent = message; },
      report(status) {
        mount.inert = editingBlocked(status);
        local.hidden = status.rev !== null;
        label.textContent = status.state === "live" ? "Live · r" + status.rev :
          status.pending ? status.pending + " unsaved · " + status.state : status.state;
      },
    });
    // Never replace local edits with a late snapshot.
    local.onclick = () => {
      connection.stop();
      mount.inert = false;
      local.hidden = true;
      label.textContent = "Local copy · save before closing";
    };
    setTimeout(() => { if (!local.hidden) local.click(); }, 5000);
    window.addEventListener("pagehide", () => connection.stop(), { once: true });
  }
  requestAnimationFrame(controller.fit);
}

// T3 rewrites its :root stylesheet on every appearance change, even when
// the system preference stays put. Standalone documents follow the OS.
const system = matchMedia("(prefers-color-scheme: dark)");
function appearance() {
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  return scheme === "dark" || scheme === "light" ? scheme : system.matches ? "dark" : "light";
}

function subscribe(change: () => void) {
  const observer = new MutationObserver(change);
  observer.observe(document.head, { childList: true, characterData: true, subtree: true });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
  system.addEventListener("change", change);
  return () => {
    observer.disconnect();
    system.removeEventListener("change", change);
  };
}

function InlineBoard() {
  const theme = React.useSyncExternalStore(subscribe, appearance);
  const [locked, setLocked] = React.useState(true);
  const [api, setApi] = React.useState<ExcalidrawImperativeAPI | null>(null);
  React.useLayoutEffect(() => {
    if (!api) return;
    const button = document.getElementById("lock") as HTMLButtonElement;
    button.disabled = false;
    button.textContent = locked ? "Unlock to edit" : "Lock";
    button.onclick = () => setLocked(value => !value);
    api.setActiveTool({ type: locked ? "hand" : "selection", locked: false });
    return () => { button.onclick = null; };
  }, [api, locked]);
  // Excalidraw's padlock and Q normally pin the active tool. In an embed
  // both are requests to return to the same pan-only mode as the header.
  React.useLayoutEffect(() => {
    if (!api || locked) return;
    return api.onStateChange(["activeTool"], () => {
      if (api.getAppState().activeTool.locked) setLocked(true);
    });
  }, [api, locked]);
  return <Excalidraw
    onExcalidrawAPI={setApi}
    viewModeEnabled={locked}
    theme={theme}
    initialData={{ elements: initial.elements, files: initial.files, appState: { currentItemFontFamily: 1 } }}
    onInitialize={ready}
    autoFocus={false}
    handleKeyboardGlobally={false}
    UIOptions={{ canvasActions: { saveToActiveFile: false } }}
  />;
}

createRoot(mount).render(<InlineBoard />);
