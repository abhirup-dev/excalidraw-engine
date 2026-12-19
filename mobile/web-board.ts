import { snapshot } from "./snapshot-cache";
import { browserSession } from "../client/browser-session";
import { version } from "../package.json";
import { restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { ExcalidrawBinding, httpFiles, type EditorApi, type EditorElement } from "../client/excalidraw-binding";
import { MAX_PRESENCE_IDS } from "../src/protocol/v2";
import { frameShot, interpolateCamera, type Shot } from "../src/canvas/camera";

// Start validation while React mounts the editor. The session still
// subscribes from the validated revision and catches up before going live.
export function loadSnapshot(board: string, socketUrl: string) {
  const endpoint = new URL("/v2/boards/" + encodeURIComponent(board) + "/snapshot", socketUrl);
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  return snapshot(endpoint).catch(() => undefined);
}

export function connectBoard(
  api: ExcalidrawImperativeAPI,
  board: string,
  socketUrl: string,
  fit: () => void,
  notice: (s: string) => void,
  authenticate: (ws: WebSocket) => void,
  onControl: (data: unknown) => void,
  reviewStatus: (connecting: boolean) => void,
  loading: ReturnType<typeof loadSnapshot>,
) {
  const url = new URL("/v2", socketUrl).href;
  let stopped = false;
  let reviews: WebSocket | undefined,
    retry: number | undefined,
    frame = 0;
  const transport = httpFiles(url, board);
  let painted: Promise<void> | undefined;
  const binding = new ExcalidrawBinding({
    editor: api as unknown as EditorApi,
    restore: (elements) =>
      restoreElements(elements as unknown as Parameters<typeof restoreElements>[0], null, {
        repairBindings: true,
      }) as unknown as EditorElement[],
    files: {
      ...transport,
      async download(id, info) {
        // Yield a frame to the initial scene and viewport fit before fetching image bytes.
        painted ??= new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        await painted;
        return stopped ? null : transport.download(id, info);
      },
    },
    onError: (error) => notice(String(error)),
  });
  function camera(shot: Shot) {
    if (shot.viewer !== "all") return;
    const { width, height, scrollX, scrollY, zoom } = api.getAppState();
    const from = { zoom: zoom.value, offsetX: scrollX * zoom.value, offsetY: scrollY * zoom.value };
    const goal = frameShot(from, width, height, shot);
    const start = performance.now(),
      duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : shot.duration;
    cancelAnimationFrame(frame);
    function step() {
      const t = duration ? Math.min(1, (performance.now() - start) / duration) : 1;
      const cam = interpolateCamera(from, goal, t);
      api.updateScene({
        appState: { zoom: { value: cam.zoom }, scrollX: cam.offsetX / cam.zoom, scrollY: cam.offsetY / cam.zoom },
      } as Parameters<typeof api.updateScene>[0]);
      if (t < 1) frame = requestAnimationFrame(step);
    }
    step();
  }
  function discussion() {
    const ws = new WebSocket(socketUrl + "?reviews");
    reviews = ws;
    authenticate(ws);
    ws.onmessage = (e) => {
      if (!stopped) onControl(JSON.parse(e.data));
    };
    ws.onclose = () => {
      if (!stopped) {
        reviewStatus(true);
        retry = window.setTimeout(discussion, 1500);
      }
    };
  }
  let cursor: { x: number; y: number } | null = null;
  let last = "",
    timer: number | undefined;
  const peers = new Map<string, unknown>();
  function renderPeers() {
    api.updateScene({ collaborators: new Map(peers) } as Parameters<typeof api.updateScene>[0]);
  }
  function publish() {
    if (timer !== undefined || stopped) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      const state = api.getAppState();
      const selection = Object.keys(state.selectedElementIds)
        .filter((id) => state.selectedElementIds[id])
        .slice(0, MAX_PRESENCE_IDS);
      const editing = state.editingTextElement ? [state.editingTextElement.id] : [];
      const signature = JSON.stringify([cursor, selection, editing]);
      if (signature === last) return;
      last = signature;
      session.send({ type: "presence", cursor, selection, editing });
    }, 50);
  }
  const off = api.onChange(publish);
  const session = browserSession({
    url,
    board,
    kind: "web",
    version: process.env.AGENT_BOARDS_RELEASE_VERSION || version,
    caps: ["presence"],
    binding,
    notice,
    fit,
    loading,
    ready: discussion,
    onMessage(msg) {
      if (msg.type === "presence") {
        if (msg.left) peers.delete(msg.session);
        else
          peers.set(msg.session, {
            username: msg.client.name ?? msg.client.kind,
            pointer: msg.cursor ? { ...msg.cursor, tool: "pointer" } : undefined,
            selectedElementIds: Object.fromEntries(
              [...(msg.selection ?? []), ...(msg.editing ?? [])].map((id) => [id, true]),
            ),
          });
        renderPeers();
      }
      if (msg.type === "camera") camera(msg as unknown as Shot);
    },
    onStatus(s) {
      if (stopped) return;
      if (s.state === "offline" || s.state === "syncing") {
        last = "";
        if (peers.size) {
          peers.clear();
          renderPeers();
        }
      }
      if (s.state === "live") publish();
      const el = document.getElementById("status")!;
      el.dataset.live = String(s.state === "live" && !s.storageError);
      el.textContent = s.storageError || (s.state === "live" ? "Live" : s.pending ? s.pending + " pending" : s.state);
      el.title = s.detail || el.textContent;
      document.getElementById("editor")!.inert =
        s.rev === null || s.state === "read-only" || s.state === "incompatible";
      if (s.state === "read-only" && s.detail) notice("Editing unavailable. " + s.detail);
      if (s.state === "conflict" || s.state === "incompatible") notice(s.detail ?? s.state);
    },
  });
  return {
    pointer({ x, y }: { x: number; y: number }) {
      cursor = { x, y };
      publish();
    },
    get status() {
      return session.status;
    },
    stop() {
      stopped = true;
      off();
      window.clearTimeout(timer);
      session.stop();
      reviews?.close();
      window.clearTimeout(retry);
      cancelAnimationFrame(frame);
    },
  };
}
