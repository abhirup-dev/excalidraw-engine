import { nativeComments, registerComments } from "../client/native-bridge";
import { fitController, visibleOffsets } from "../client/fit";
import { discussionSession } from "../client/discussion";
import "./boot";
import { BoardMenu, EditorControls } from "./EditorControls";
import { Contents } from "./Contents";
import React from "react";
import { bindBoardLock } from "../client/board-lock";
import { SyncStatus, viewerVersion } from "./SyncStatus";
import type { SessionStatus } from "../client/session";
import { requiresBrowser, updateRecent } from "./board-history";
import { Header, Launch } from "./Shell";
import { editingBlocked } from "../client/browser-session";
import { connectBoard, loadSnapshot } from "../client/web-board";
import { frameShot, interpolateCamera } from "../src/canvas/camera";
import { flowPoint } from "../src/canvas/motion";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { navigation } from "../client/navigation";
import { Excalidraw, restoreElements } from "@excalidraw/excalidraw";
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
if (native) document.documentElement.classList.add("android-viewer");
const readLink = (raw: string) => parseBoardPath(raw, native ? undefined : location.origin);
const embedded = !native && location.pathname.startsWith("/embed/");
const viewOnly = embedded && new URLSearchParams(location.search).get("mode") !== "edit";
const root = createRoot(document.getElementById("app")!);
const globals = window as Window & {
  agentBoardSync?: ReturnType<typeof connectBoard>;
  agentBoardCamera?: { frameShot: typeof frameShot; interpolateCamera: typeof interpolateCamera };
  agentBoardFlowPoint?: typeof flowPoint;
};
globals.agentBoardCamera = { frameShot, interpolateCamera };
globals.agentBoardFlowPoint = flowPoint;
let current = "";
// Fits the open board to what is visible, on load, on request and as panels come and go.
let controller: ReturnType<typeof fitController> | undefined;
const nav = navigation(
  { current: () => current, open: launch, home, comments: () => window.agentComments },
  native
    ? {
        minimize: () => void App.minimizeApp(),
        async start(back) {
          await App.addListener("backButton", back);
          await App.addListener("appUrlOpen", ({ url }) => launch(url));
          const first = await App.getLaunchUrl();
          if (!current) launch(first?.url ?? "");
        },
      }
    : undefined,
);
// Commit the previous Back action before another hardware press arrives.
function registerBack(back: () => boolean) {
  return nav.register(() => flushSync(back));
}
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
  delete globals.agentBoardSync;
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
declare const __ANDROID_HTTP_HOSTS__: string[] | null;
function needsBrowser(url: string) {
  return native && requiresBrowser(url, __ANDROID_HTTP_HOSTS__);
}
function launch(raw: string) {
  const link = readLink(raw);
  if (!link || needsBrowser(link.url)) {
    if (current && !link) return;
    if (current) leave();
    document.title = "Agent Boards";
    root.render(
      <Launch
        key={raw}
        native={native}
        initial={raw}
        needsBrowser={needsBrowser}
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
  const { socket: socketUrl, reviewScope } = boardConnection(link);
  let remembered = false;
  const loading = loadSnapshot(board, socketUrl);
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
  function connect(editor: ExcalidrawImperativeAPI, report: (s: SessionStatus) => void) {
    if (current !== url || api) return;
    api = editor;
    globals.reviewEditor = api as unknown as Window["reviewEditor"];
    // The native inspector resizes the canvas. The web comments panel moves the camera itself.
    controller = fitController(api, offsets, () => !nativeComments && !!globals.agentComments?.visible);
    window.addEventListener("agent-comments-visibility", controller.released);
    const discussion = viewOnly ? undefined : discussionSession(socketUrl, reviewScope, notice, reviewStatus, (value) => {
      if (!window.agentComments && value) ensureComments(reviewScope);
      else window.dispatchEvent(new Event("review-changed"));
    });
    if (discussion) {
      window.currentReview = discussion.current;
      window.submitReview = discussion.submit;
    }
    globals.agentBoardSync = connectBoard({
      api,
      board,
      socketUrl,
      fit,
      notice,
      discussion,
      viewOnly,
      loading,
      offsets,
      restoreElements,
      version: viewerVersion,
      report(status) {
        document.getElementById("editor")!.inert = editingBlocked(status);
        report(status);
        if (native && !remembered && status.state === "live") {
          remembered = true;
          updateRecent(url);
        }
        if (embedded && status.state === "live" && window.parent !== window)
          window.parent.postMessage({ type: "agent-board-ready" }, "*");
      },
    });
  }
  function comment(id?: string) {
    if (!api) return;
    window.toggleAgentComments(reviewScope, id);
  }
  const recoveries = () => globals.agentBoardSync?.recoveries() ?? Promise.resolve([]);
  // Keep high-frequency revision and acknowledgement updates inside the badge.
  const statusRef = React.createRef<(status: SessionStatus) => void>();
  function Status() {
    const [status, report] = React.useState<SessionStatus>();
    React.useImperativeHandle(statusRef, () => report, []);
    if (viewOnly) return <small role="status">{status?.state === "live" ? "Live · View only" : status?.state ?? "Connecting"}</small>;
    return <SyncStatus status={status} recoveries={recoveries} />;
  }
  function Board() {
    const systemTheme = useBoardTheme();
    const [theme, setTheme] = React.useState<"light" | "dark" | "system">("system");
    const [waiting, setWaiting] = React.useState(native);
    const [ready, setReady] = React.useState(false);
    const [locked, setLocked] = React.useState(embedded);
    // The first snapshot can fit before Android mounts the dock. Measure it once after commit.
    React.useLayoutEffect(() => {
      if (native && ready && !waiting) fit();
    }, [ready, waiting]);
    React.useLayoutEffect(() => {
      if (ready && !viewOnly) return bindBoardLock(api, locked, () => setLocked(true));
    }, [ready, locked]);
    return (
      <React.Fragment>
        {embedded ? (
          <div className="embed-bar">
            <strong>{board}</strong><Status />
            <button type="button" onClick={fitAll}>Fit</button>
            <a href={url} target="_blank" rel="noopener noreferrer">Open board ↗</a>
          </div>
        ) : <Header url={url} sync={<Status />} onBack={nav.back} onFit={fitAll} onComments={() => comment()}>
          {ready ? (
            <Contents board={board} api={api} register={registerContents} fit={fit} offsets={offsets} />
          ) : (
            <strong>{board}</strong>
          )}
        </Header>}
        <div id="notice" hidden role="alert" />
        <div id="editor" inert data-waiting={waiting || undefined}>
          {waiting && <div className="board-loading" role="status">Waiting for the board…</div>}
          <Excalidraw
            viewModeEnabled={locked}
            zenModeEnabled={viewOnly || undefined}
            onPointerUpdate={({ pointer }) => globals.agentBoardSync?.pointer?.(pointer)}
            onInitialize={(editor) => {
              connect(editor, (s) => {
                if (native) setWaiting(s.rev === null);
                statusRef.current?.(s);
              });
              if (!viewOnly) registerComments(
                () => comment(),
                () => {
                  const open = editor.getAppState().openSidebar;
                  editor.toggleSidebar({ name: "default", tab: "library", force: open?.tab !== "library" });
                },
                fitAll,
              );
              setReady(true);
            }}
            theme={theme === "system" ? systemTheme : theme}
            onThemeChange={setTheme}
            handleKeyboardGlobally={!embedded}
          >
            {!viewOnly && <BoardMenu theme={theme} />}
          </Excalidraw>
          {ready && locked && !viewOnly && (
            <button className="unlock-board" type="button" onClick={() => setLocked(false)}>Unlock to edit</button>
          )}
          {ready && !viewOnly && <EditorControls api={api} />}
        </div>
        {ready && !waiting && !viewOnly && <PhoneDock locked={locked} registerBack={registerBack} api={api} fit={fitAll} comment={comment} />}
      </React.Fragment>
    );
  }
  root.render(<Board key={link.url} />);
}
if (embedded) launch(location.origin + location.pathname.replace("/embed/", "/b/"));
else await nav.start();
