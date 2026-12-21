import { createUnknownElementAdapter } from "./unknown-elements";
import { snapshot } from "./snapshot-cache";
import { browserSession } from "./browser-session";
import type { SessionStatus } from "./session";
import type { restoreElements as restore } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { ExcalidrawBinding, httpFiles, type EditorApi, type EditorElement } from "./excalidraw-binding";
import { MAX_PRESENCE_IDS } from "../src/protocol/v2";
import type { CameraInsets, Shot } from "../src/canvas/camera";
import { browserCamera } from "./browser-camera.ts";

// Start validation while React mounts the editor. The session still
// subscribes from the validated revision and catches up before going live.
export function loadSnapshot(board: string, socketUrl: string) {
  const endpoint = new URL("/v2/boards/" + encodeURIComponent(board) + "/snapshot", socketUrl);
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  return snapshot(endpoint).catch(() => undefined);
}

export function connectBoard({
  api,
  board,
  socketUrl,
  fit,
  notice,
  discussion,
  viewOnly = false,
  inline,
  loading,
  report,
  offsets,
  restoreElements,
  version,
}: {
  api: ExcalidrawImperativeAPI;
  board: string;
  socketUrl: string;
  fit: () => void;
  notice: (message: string) => void;
  discussion?: { start(): void; stop(): void };
  viewOnly?: boolean;
  inline?: string;
  loading: ReturnType<typeof loadSnapshot>;
  report: (status: SessionStatus) => void;
  offsets?: () => CameraInsets;
  restoreElements: typeof restore;
  version: string;
}) {
  const endpoint = new URL("/v2", socketUrl);
  if (inline) endpoint.searchParams.set("inline", inline);
  const url = endpoint.href;
  let stopped = false;
  let offlineNotice: string | null = null;
  function showNotice(message: string) {
    offlineNotice = null;
    notice(message);
  }
  function setOfflineNotice(message: string | null) {
    if (message === null) {
      if (offlineNotice === null) return;
      offlineNotice = null;
      notice("");
      return;
    }
    if (offlineNotice === message) return;
    offlineNotice = message;
    notice(message);
  }
  const transport = httpFiles(url, board);
  let painted: Promise<void> | undefined;
  const binding = new ExcalidrawBinding({
    displayUnknown: true,
    diagramBatchMs: 16,
    ...createUnknownElementAdapter(
      api as unknown as EditorApi,
      (elements) =>
        restoreElements(elements as unknown as Parameters<typeof restoreElements>[0], null, {
          repairBindings: true,
        }) as unknown as EditorElement[],
    ),
    files: {
      ...transport,
      async download(id, info) {
        // Yield a frame to the initial scene and viewport fit before fetching image bytes.
        painted ??= new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        await painted;
        return stopped ? null : transport.download(id, info);
      },
    },
    onError: (error) => showNotice(String(error)),
  });
  const camera = browserCamera(api, "web", offsets);
  let cursor: { x: number; y: number } | null = null;
  let last = "",
    timer: number | undefined;
  let highlight: number | undefined;
  const peers = new Map<string, unknown>();
  function renderPeers() {
    api.updateScene({ collaborators: new Map(peers) } as Parameters<typeof api.updateScene>[0]);
  }
  function publish() {
    if (viewOnly || timer !== undefined || stopped) return;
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
    ephemeral: !!inline,
    kind: "web",
    version,
    onRecovery(record) {
      if (!stopped)
        showNotice(
          (record.reason === "too_large" ? "An edit was too large to sync." : "Board history changed.") +
            " Download saved edits from Sync details.",
        );
    },
    // CLI requests have no persistent presence socket. Show just the latest
    // committed agent edit, bounded like a live selection, then clear it.
    onDelta({ tx, elements }) {
      if (stopped || tx?.actor.kind !== "agent" || !elements.length) return;
      const ids = elements.filter((e) => !e.isDeleted).slice(0, MAX_PRESENCE_IDS);
      window.clearTimeout(highlight);
      const key = "agent:latest";
      if (ids.length) {
        peers.set(key, {
          username: tx.actor.name ?? tx.client,
          selectedElementIds: Object.fromEntries(ids.map((e) => [e.id, true])),
        });
        highlight = window.setTimeout(() => {
          if (peers.delete(key)) renderPeers();
        }, 1500);
      } else peers.delete(key);
      renderPeers();
    },
    onAck(ack) {
      if (stopped || ack.duplicate) return;
      const conflicts = ack.results.flatMap((r) =>
        r.status === "gone"
          ? [r.id + " was already deleted"]
          : r.overwrote?.length
            ? ["Your edit overwrote " + r.overwrote.join(", ") + " on " + r.id]
            : [],
      );
      if (conflicts.length)
        showNotice(
          conflicts.slice(0, 3).join(". ") + (conflicts.length > 3 ? " and " + (conflicts.length - 3) + " more." : "."),
        );
    },
    viewOnly,
    caps: viewOnly ? [] : ["presence"],
    binding,
    notice: showNotice,
    fit,
    loading,
    ...(discussion && { ready: discussion.start }),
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
      if (msg.type === "camera") camera.move(msg as unknown as Shot);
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
      if (s.state === "read-only" && s.detail) showNotice("Editing unavailable. " + s.detail);
      else if (s.state === "conflict" || s.state === "incompatible") showNotice(s.detail ?? s.state);
      else if (!inline && s.rev === null && (s.state === "offline" || (offlineNotice !== null && s.state === "connecting"))) {
        setOfflineNotice(
          s.pending
            ? `Board unavailable offline. ${s.pending} pending ${s.pending === 1 ? "change" : "changes"} saved for this board and will sync on reconnect.`
            : "Board unavailable offline. Reconnect to load this board.",
        );
      } else if (s.rev !== null) {
        setOfflineNotice(null);
      }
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
      discussion?.stop();
      camera.stop();
    },
  };
}
