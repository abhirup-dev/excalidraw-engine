import { restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { ExcalidrawBinding, httpFiles, type EditorApi, type EditorElement } from "../client/excalidraw-binding";
import { randomId } from "../client/id";
import { leaseLocks, Outbox, outboxKey } from "../client/outbox";
import { IndexedDbStorage } from "../client/outbox-idb";
import { Session } from "../client/session";
import { frameShot, interpolateCamera, type Shot } from "../src/canvas/camera";

function identity(storage: Storage, key: string) {
  const id = storage.getItem(key) ?? randomId();
  storage.setItem(key, id);
  return id;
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
) {
  const url = new URL("/v2", socketUrl).href;
  const storage = new IndexedDbStorage();
  let stopped = false,
    fitted = false;
  let session: Session | undefined, box: Outbox | undefined;
  let reviews: WebSocket | undefined,
    retry: number | undefined,
    frame = 0;
  const binding = new ExcalidrawBinding({
    editor: api as unknown as EditorApi,
    restore: (elements) =>
      restoreElements(elements as unknown as Parameters<typeof restoreElements>[0], null, {
        repairBindings: true,
      }) as unknown as EditorElement[],
    files: httpFiles(url, board),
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
  async function start() {
    const owner = identity(sessionStorage, "agentboards:tab");
    const id = identity(localStorage, "agentboards:install");
    box = await Outbox.claim(storage, outboxKey(url, board), leaseLocks(localStorage, owner));
    if (stopped) {
      await box.close();
      storage.close();
      return;
    }
    session = new Session({
      url,
      board,
      client: { id, kind: "web" },
      outbox: box,
      ...binding.handlers,
      onSnapshot(state, info) {
        binding.handlers.onSnapshot?.(state, info);
        if (!fitted) {
          fitted = true;
          requestAnimationFrame(() => {
            if (!stopped) fit();
          });
        }
      },
      onMessage(msg) {
        if (msg.type === "camera") camera(msg as unknown as Shot);
      },
      onRecovery(record) {
        notice("Board restored. Your previous edits were saved for recovery at " + record.location);
      },
      onStatus(s) {
        if (stopped) return;
        const el = document.getElementById("status")!;
        el.dataset.live = String(s.state === "live" && !s.storageError);
        el.textContent = s.storageError || (s.state === "live" ? "Live" : s.pending ? s.pending + " pending" : s.state);
        el.title = s.detail || el.textContent;
        document.getElementById("editor")!.inert =
          s.rev === null || s.state === "read-only" || s.state === "incompatible";
        if (s.state === "conflict" || s.state === "incompatible") notice(s.detail ?? s.state);
      },
    });
    binding.attach(session);
    session.start();
    discussion();
  }
  void start().catch((error) => {
    if (!stopped) notice(String(error));
  });
  return {
    get status() {
      return session?.status ?? { state: "connecting" };
    },
    stop() {
      stopped = true;
      binding.stop();
      session?.stop();
      reviews?.close();
      window.clearTimeout(retry);
      cancelAnimationFrame(frame);
      if (box) void box.close().finally(() => storage.close());
    },
  };
}
