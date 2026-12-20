import { createUnknownElementAdapter } from "./unknown-elements";
import { snapshot } from "./snapshot-cache";
import { browserSession } from "../client/browser-session";
import { viewerVersion } from "./SyncStatus";
import type { SessionStatus } from "../client/session";
import { restoreElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { ExcalidrawBinding, httpFiles, type EditorApi, type EditorElement } from "../client/excalidraw-binding";
import { MAX_PRESENCE_IDS } from "../src/protocol/v2";
import type { CameraInsets } from "../src/canvas/camera";
import { browserCamera } from "../client/browser-camera.js";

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
  onDiscussionSocket: (ws: WebSocket) => void,
  onControl: (data: unknown) => void,
  reviewStatus: (connecting: boolean) => void,
  loading: ReturnType<typeof loadSnapshot>,
  report: (status: SessionStatus) => void,
  offsets?: () => CameraInsets,
) {
  const url = new URL("/v2", socketUrl).href;
  let stopped = false;
  let reviews: WebSocket | undefined,
    retry: number | undefined;
  const transport = httpFiles(url, board);
  let painted: Promise<void> | undefined;
  const binding = new ExcalidrawBinding({
    displayUnknown: true,
    diagramBatchMs: 16,
    ...createUnknownElementAdapter(api as unknown as EditorApi, (elements) =>
      restoreElements(elements as unknown as Parameters<typeof restoreElements>[0], null, {
        repairBindings: true,
      }) as unknown as EditorElement[]),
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
  const camera = browserCamera(api, "web", offsets);
  function discussion() {
    const ws = new WebSocket(socketUrl);
    reviews = ws;
    onDiscussionSocket(ws);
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
  let highlight: number | undefined;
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
    version: viewerVersion,
    onRecovery(record) {
      if (!stopped) notice((record.reason === "too_large" ? "An edit was too large to sync." : "Board history changed.") + " Download saved edits from Sync details.");
    },
    // CLI requests have no persistent presence socket. Show just the latest
    // committed agent edit, bounded like a live selection, then clear it.
    onDelta({ tx, elements }) {
      if (stopped || tx?.actor.kind !== "agent" || !elements.length) return;
      const ids = elements.filter(e => !e.isDeleted).slice(0, MAX_PRESENCE_IDS);
      window.clearTimeout(highlight);
      const key = "agent:latest";
      if (ids.length) {
        peers.set(key, {
          username: tx.actor.name ?? tx.client,
          selectedElementIds: Object.fromEntries(ids.map(e => [e.id, true])),
        });
        highlight = window.setTimeout(() => {
          if (peers.delete(key)) renderPeers();
        }, 1500);
      } else peers.delete(key);
      renderPeers();
    },
    onAck(ack) {
      if (stopped || ack.duplicate) return;
      const conflicts = ack.results.flatMap(r => r.status === "gone" ? [r.id + " was already deleted"] :
        r.overwrote?.length ? ["Your edit overwrote " + r.overwrote.join(", ") + " on " + r.id] : []);
      if (conflicts.length) notice(conflicts.slice(0,3).join(". ") + (conflicts.length > 3 ? " and " + (conflicts.length-3) + " more." : "."));
    },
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
      if (msg.type === "camera") camera.move(msg);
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
      report(s);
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
    recoveries: session.recoveries,
    get status() {
      return session.status;
    },
    stop() {
      stopped = true;
      off();
      window.clearTimeout(timer);
      window.clearTimeout(highlight);
      session.stop();
      reviews?.close();
      window.clearTimeout(retry);
      camera.stop();
    },
  };
}
