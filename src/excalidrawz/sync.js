import { browserSession } from "../../client/browser-session.ts";
import { ExcalidrawBinding, httpFiles } from "../../client/excalidraw-binding.ts";
import { version } from "../../package.json";

window.agentBoardSync?.stop();
window.agentBoardSync = attach(window.agentBoardConfig);

function attach(config) {
  let helper;
  const { board, allowedBoards } = config;
  const badge = document.createElement("output");
  Object.assign(badge.style, {
    position: "fixed",
    left: "12px",
    bottom: "12px",
    zIndex: "9999",
    font: "12px system-ui",
    background: "#202332",
    color: "white",
    padding: "5px 9px",
    borderRadius: "6px",
    maxWidth: "60vw",
  });
  document.body.appendChild(badge);
  const root = document.querySelector(".excalidraw") ?? document.querySelector("#root");
  const wasInert = root?.inert;
  let stopped = false,
    session,
    blocked,
    fitFrame,
    wait,
    warning;
  function block(error) {
    blocked = { state: "blocked", error };
    badge.textContent = error;
    if (root) root.inert = true;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    window.removeEventListener("pagehide", stop);
    clearTimeout(wait);
    session?.stop();
    cancelAnimationFrame(fitFrame);
    cancelAnimationFrame(cameraFrame);
    cancelAnimationFrame(motionFrame);
    layer?.remove();
    badge.remove();
    if (root) root.inert = wasInert;
  }
  const remote = { captureUpdate: "NEVER" };
  let motionFrame, layer;
  function motion() {
    motionFrame = undefined;
    if (stopped || !window.agentBoardFlowPoint || !window.document?.body) return;
    const animated = helper.getElementsIncludingDeleted().filter((el) => !el.isDeleted && el.customData?.flow === true);
    if (!animated.length || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      layer?.remove();
      layer = null;
      return;
    }
    if (!layer) {
      layer = document.createElement("div");
      Object.assign(layer.style, {
        position: "fixed",
        inset: "0",
        pointerEvents: "none",
        overflow: "hidden",
        zIndex: "1",
      });
      document.body.appendChild(layer);
    }
    const state = helper._api.getAppState(),
      zoom = state.zoom.value;
    let count = 0;
    for (const el of animated) {
      const point = window.agentBoardFlowPoint(el, Date.now());
      if (!point) continue;
      const dot = layer.children[count++] ?? layer.appendChild(document.createElement("div"));
      const left = (point[0] + state.scrollX) * zoom + state.offsetLeft - 5;
      const top = (point[1] + state.scrollY) * zoom + state.offsetTop - 5;
      Object.assign(dot.style, {
        position: "absolute",
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        background: "#0ca678",
        boxShadow: "0 0 0 2px white",
        transform: "translate(" + left + "px," + top + "px)",
      });
    }
    while (layer.children.length > count) layer.lastChild.remove();
    if (count) motionFrame = window.requestAnimationFrame(motion);
  }
  let cameraFrame;
  function moveCamera(shot) {
    if ((shot.viewer && shot.viewer !== "all" && shot.viewer !== (config.viewer ?? "mac")) || !window.agentBoardCamera)
      return;
    const api = helper._api;
    const { width, height, scrollX, scrollY, zoom } = api.getAppState();
    const from = { zoom: zoom.value, offsetX: scrollX * zoom.value, offsetY: scrollY * zoom.value };
    const { frameShot, interpolateCamera } = window.agentBoardCamera;
    const goal = frameShot(from, width, height, shot);
    const start = performance.now();
    const duration = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : shot.duration;
    if (cameraFrame) window.cancelAnimationFrame(cameraFrame);
    const step = () => {
      if (stopped) return;
      const t = duration ? (performance.now() - start) / duration : 1;
      const cam = interpolateCamera(from, goal, t);
      api.updateScene({
        appState: {
          zoom: { value: cam.zoom },
          scrollX: cam.offsetX / cam.zoom,
          scrollY: cam.offsetY / cam.zoom,
        },
        ...remote,
      });
      cameraFrame = t < 1 ? window.requestAnimationFrame(step) : undefined;
    };
    step();
  }

  function connect() {
    try {
      if (!board || !Array.isArray(allowedBoards) || !allowedBoards.includes(board))
        return block("Board missing from allowedBoards");
      const endpoint = new URL(config.url);
      if (!["ws:", "wss:"].includes(endpoint.protocol)) return block("Invalid board URL");
      const journal = localStorage.getItem("herdr-draw:recovery:v1:" + JSON.stringify([endpoint.href, board]));
      if (journal !== null && journal !== "[]")
        return block("Unsent edits preserved. Sync this board in the previous app before upgrading.");
      helper = window.excalidrawZHelper;
      const api = helper?._api;
      if (!api) {
        wait = setTimeout(connect, 100);
        return;
      }
      const url = new URL("/v2", endpoint).href;
      const editor = {
        getSceneElementsIncludingDeleted: () => helper.getElementsIncludingDeleted(),
        getAppState: () => api.getAppState(),
        getFiles: () => api.getFiles(),
        addFiles: (files) => {
          if (!stopped) api.addFiles(files);
        },
        onChange: (fn) => api.onChange(fn),
        updateScene({ elements }) {
          if (stopped) return;
          const finish = helper._beginStateChangeSuppression?.();
          try {
            helper.replaceAllElements(elements, remote);
            if (!motionFrame && elements.some((el) => el.customData?.flow)) motionFrame = requestAnimationFrame(motion);
          } finally {
            finish?.();
          }
        },
      };
      const notice = (error) => {
        if (!stopped) badge.textContent = warning = error;
      };
      const binding = new ExcalidrawBinding({ editor, files: httpFiles(url, board), onError: notice });
      session = browserSession({
        url,
        board,
        kind: "mac",
        version,
        binding,
        notice,
        accept(state) {
          const ids = new Set(state.elements.map((el) => el.id));
          if (!helper.getElementsIncludingDeleted().some((el) => !el.isDeleted && !ids.has(el.id))) return true;
          block("Local shapes missing from the board. Save a copy before syncing.");
          return false;
        },
        fit() {
          fitFrame = requestAnimationFrame(() => {
            fitFrame = requestAnimationFrame(() => {
              if (!stopped) helper.zoomToFit?.({ animate: false, duration: 0, viewportZoomFactor: 0.76 });
            });
          });
        },
        onMessage(msg) {
          if (!stopped && msg.type === "camera") moveCamera(msg);
        },
        onStatus(s) {
          if (stopped || blocked) return;
          if (root) root.inert = wasInert || s.rev === null || ["read-only", "incompatible"].includes(s.state);
          badge.textContent = s.storageError || warning || s.detail || (s.pending ? s.pending + " pending" : s.state);
        },
      });
    } catch (error) {
      block(String(error));
    }
  }
  window.addEventListener("pagehide", stop);
  if (root) root.inert = true;
  badge.textContent = "Connecting…";
  connect();
  return {
    stop,
    get status() {
      return blocked ?? session?.status ?? { state: "connecting" };
    },
  };
}
