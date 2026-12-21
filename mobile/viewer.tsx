import { nativeComments, registerComments } from "../client/annotations/native-panel";
import { fitController, visibleOffsets } from "./fit";
import { discussionMessageSchema, discussionReplySchema } from "../src/protocol/discussion";
import { MAX_REVIEW } from "../src/protocol/ops";
import {commentDiff} from "../src/protocol/comments";
import {readReview} from "../client/annotations/model";
import {randomId} from "../client/id";
import "./boot";
import { BoardMenu, EditorControls } from "./EditorControls";
import { Contents } from "./Contents";
import React from "react";
import { SyncStatus } from "./SyncStatus";
import type { SessionStatus } from "../client/session";
import { Header, Launch } from "./Shell";
import { connectBoard, loadSnapshot } from "./web-board";
import { frameShot, interpolateCamera } from "../src/canvas/camera";
import { flowPoint } from "../src/canvas/motion";
import { createRoot } from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import { navigation } from "./navigation";
import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import "./tokens.css";
import "./app.css";
import "./native-toolbar.css";
import { PhoneDock } from "./PhoneDock";
import { ensureComments } from "../client/annotations/comments";
import { boardConnection, parseBoardPath } from "../client/board-address";
const themeQuery = matchMedia("(prefers-color-scheme: dark)");
function useBoardTheme() {
  return React.useSyncExternalStore(subscribeTheme, () =>
    themeQuery.matches ? ("dark" as const) : ("light" as const),
  );
}
function subscribeTheme(change: () => void) {
  themeQuery.addEventListener("change", change);
  return () => themeQuery.removeEventListener("change", change);
}
const native = Capacitor.isNativePlatform();
const readLink = (raw:string)=>parseBoardPath(raw,native?undefined:location.origin);
const root = createRoot(document.getElementById("app")!);
const globals = window as any;
globals.agentBoardCamera = { frameShot, interpolateCamera };
globals.agentBoardFlowPoint = flowPoint;
let current = "";
// Fits the open board to what is visible, on load, on request and as panels come and go.
let controller: ReturnType<typeof fitController> | undefined;
const nav = navigation({ current: () => current, open: launch, home });
function release() {
  if (!controller) return;
  window.removeEventListener("agent-comments-visibility", controller.released);
  controller.stop();
  controller = undefined;
}
function reviewStatus(connecting: boolean) {
  if (window.reviewConnecting === connecting) return;
  window.reviewConnecting = connecting;
  window.dispatchEvent(new Event("review-connection"));
}
function leave() {
  release();
  globals.agentBoardSync?.stop();
  globals.agentComments?.stop();
  delete globals.reviewEditor;
  delete globals.submitReview;
  delete window.currentReview;
  current = "";
}
function home() {
  leave();

  document.title = "Agent Boards";
  launch("");
}
function launch(raw: string) {
  const link = readLink(raw);
  if (!link) {
    if (current) return;
    root.render(
      <Launch
        onSubmit={(value) => {
          if (!readLink(value)) return false;
          nav.open(value);
          return true;
        }}
      />,
    );
    return;
  }
  if (current === link.url) return;
  if (current) leave();
  current = link.url;
  reviewStatus(true);
  const { board, url } = link;
  document.title = board + " · Agent Boards";
  let api: ExcalidrawImperativeAPI;
  let socket: WebSocket | undefined;
  const { socket: socketUrl, reviewScope } = boardConnection(link);
  const loading = loadSnapshot(board, socketUrl);
  const reviewKey = "agentboards:drafts:" + reviewScope;
  let currentReview: string | null = null;
  const pendingKey = reviewKey + ":pending";
  let version = -1, epoch="";
  function notice(message: string) {
    const el = document.getElementById("notice")!;
    el.hidden = !message;
    el.textContent = message;
  }
  function fit() {
    controller?.fit();
  }
  function offsets() {
    return visibleOffsets(api, document.querySelector("#editor .excalidraw") ?? document.getElementById("editor")!);
  }
  let resetContents: (() => void) | undefined;
  function registerContents(back: () => boolean, reset: () => void) {
    resetContents = reset;
    const off = nav.registerSection(back);
    return () => {
      off();
      resetContents = undefined;
    };
  }
  function fitAll() {
    resetContents?.();
    fit();
  }
  function connect(editor: ExcalidrawImperativeAPI, report: (s:SessionStatus)=>void) {
    if (current !== url || api) return;
    api = editor;
    globals.reviewEditor = api;
    // The native inspector resizes the canvas. The web comments panel moves the camera itself.
    controller = fitController(api, offsets, () => !nativeComments && !!globals.agentComments?.visible);
    window.addEventListener("agent-comments-visibility", controller.released);
    window.currentReview = () => currentReview;
    window.submitReview = (value: string) => {
      if (new TextEncoder().encode(value).length > MAX_REVIEW) {
        notice("Discussion is too large to sync.");
        return false;
      }
      if (socket?.readyState !== 1 || version < 0 || localStorage.getItem(pendingKey)) return false;
      const next=readReview(value);
      const msg = JSON.stringify({
        epoch, version, requestId:randomId(),ops:commentDiff(readReview(currentReview),next),labels:next.labels
      });
      localStorage.setItem(pendingKey, msg);
      socket.send(msg);
      currentReview = value;
      return true;
    };
    function onDiscussionSocket(ws: WebSocket) {
      socket = ws;
      version = -1;
    }
    function onControl(raw: unknown) {
      const frame = discussionReplySchema.safeParse(raw);
      if (!frame.success) {notice("Invalid discussion response.");return;}
      const {review,accepted,rejected,error} = frame.data;
      let saved = localStorage.getItem(pendingKey);
      let pending;
      if (saved) {
        try {pending = discussionMessageSchema.parse(JSON.parse(saved));}
        catch {
          localStorage.setItem(reviewKey + ":conflict:" + Date.now(), saved);
          localStorage.removeItem(pendingKey);
          saved = null;
          notice("An unreadable draft was saved for recovery.");
        }
      }
      if (typeof rejected === "string") {
        if (!saved || pending?.requestId !== rejected) return;
        localStorage.setItem(`${reviewKey}:conflict:${Date.now()}:${rejected}`, saved);
        localStorage.removeItem(pendingKey);
        notice(`${error} Your draft was saved locally.`);
        if (review.epoch !== epoch || review.version < version) return;
      }
      version = review.version;
      epoch = review.epoch;
      reviewStatus(false);
      if (saved && pending && typeof rejected !== "string") {
        if (pending.requestId !== accepted) {
          if (epoch && epoch === pending.epoch && version === pending.version) {
            socket!.send(saved);
            return;
          }
          localStorage.setItem(reviewKey + ":conflict:" + Date.now(), saved);
          notice("Another reviewer changed this discussion. Your draft was saved locally. Reopen comments to review.");
        }
        localStorage.removeItem(pendingKey);
      }
      // Acknowledging our own write must not replace the focused composer.
      if (review.value === currentReview) return;
      currentReview = review.value;
      if (!window.agentComments && currentReview) ensureComments(reviewScope);
      else window.dispatchEvent(new Event("review-changed"));
    }
    globals.agentBoardSync = connectBoard(api, board, socketUrl, fit, notice, onDiscussionSocket, onControl, reviewStatus, loading, report, offsets);
  }
  function comment(id?: string) {
    if (!api || globals.agentBoardSync?.status.phase === "blocked") return;
    window.toggleAgentComments(reviewScope, id);
  }
  const recoveries = () => globals.agentBoardSync?.recoveries() ?? Promise.resolve([]);
  // Keep high-frequency revision and acknowledgement updates inside the badge.
  const statusRef = React.createRef<(status: SessionStatus) => void>();
  function Status() {
    const [status, report] = React.useState<SessionStatus>();
    React.useImperativeHandle(statusRef, () => report, []);
    return <SyncStatus status={status} recoveries={recoveries} />;
  }
  function Board() {
    const systemTheme = useBoardTheme();
    const [theme, setTheme] = React.useState<"light" | "dark" | "system">("system");
    const [ready, setReady] = React.useState(false);
    return (
      <React.Fragment>
        <Header url={url} sync={<Status />} onBack={nav.back} onFit={fitAll} onComments={() => comment()}>
          {ready ? (
            <Contents board={board} api={api} register={registerContents} fit={fit} offsets={offsets} />
          ) : (
            <strong>{board}</strong>
          )}
        </Header>
        <div id="notice" hidden role="alert" />
        <div id="editor" inert>
          <Excalidraw
            onPointerUpdate={({ pointer }) => globals.agentBoardSync?.pointer?.(pointer)}
            onInitialize={(editor) => {
              connect(editor, (s) => statusRef.current?.(s));
              registerComments(() => comment(), () => {
                const open = editor.getAppState().openSidebar;
                editor.toggleSidebar({ name: "default", tab: "library", force: open?.tab !== "library" });
              }, fitAll);
              setReady(true);
            }}
            theme={theme === "system" ? systemTheme : theme}
            onThemeChange={setTheme}
            handleKeyboardGlobally={true}
          >
            <BoardMenu theme={theme} />
          </Excalidraw>
          {ready && <EditorControls api={api} />}
        </div>
        {ready && <PhoneDock registerBack={nav.register} api={api} fit={fitAll} comment={comment} />}
      </React.Fragment>
    );
  }
  root.render(<Board key={link.url} />);
}
await nav.start();
