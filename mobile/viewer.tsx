import {commentDiff} from "../src/protocol/comments";
import {readReview} from "../client/annotations/model";
import {randomId} from "../client/id";
import "./boot";
import { Contents } from "./Contents";
import React from "react";
import { Header, Launch } from "./Shell";
import { connectBoard } from "./web-board";
import { connectGateway } from "./gateway-board";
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
import { PhoneDock } from "./PhoneDock";
import "../client/annotations/comments";
import { boardConnection, parseBoardPath, parseNativeLink, parseLink } from "../src/sharing/links";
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
const readLink = native
  ? parseNativeLink
  : (raw: string) => parseLink(raw, location.origin) ?? parseBoardPath(raw, location.origin);
const root = createRoot(document.getElementById("app")!);
const globals = window as any;
globals.agentBoardCamera = { frameShot, interpolateCamera };
globals.agentBoardFlowPoint = flowPoint;
let current = "";
const nav = navigation({ current: () => current, open: launch, home });
function reviewStatus(connecting: boolean) {
  if (window.reviewConnecting === connecting) return;
  window.reviewConnecting = connecting;
  window.dispatchEvent(new Event("review-connection"));
}
function leave() {
  globals.agentBoardSync?.stop();
  globals.agentComments?.stop();
  delete globals.reviewEditor;
  delete globals.submitReview;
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
  const { board, token, url } = link;
  document.title = board + " · Agent Boards";
  let api: ExcalidrawImperativeAPI;
  let socket: WebSocket | undefined;
  const { socket: socketUrl, reviewScope } = boardConnection(link);
  const reviewKey = "agentboards:review:v1:" + reviewScope;
  const pendingKey = reviewKey + ":pending";
  let version = -1;
  function notice(message: string) {
    const el = document.getElementById("notice")!;
    el.hidden = !message;
    el.textContent = message;
  }
  function fit() {
    const target = api?.getSceneElements();
    if (target?.length)
      api.setViewport({
        target,
        fit: "scale-down",
        animation: false,
        offsets: { ui: true, left: 20, right: 20, top: 20, bottom: innerWidth < 700 ? 105 : 20 },
      });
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
  function connect(editor: ExcalidrawImperativeAPI) {
    if (current !== url || api) return;
    api = editor;
    globals.reviewEditor = api;
    globals.submitReview = (value: string) => {
      if (value.length > 500000) {
        notice("Discussion is too large to sync.");
        return false;
      }
      if (socket?.readyState !== 1 || version < 0 || localStorage.getItem(pendingKey)) return false;
      const next=readReview(value);
      const msg = token ? JSON.stringify({version,value}) : JSON.stringify({
        version, requestId:randomId(),ops:commentDiff(readReview(localStorage.getItem(reviewKey)),next),labels:next.labels
      });
      localStorage.setItem(pendingKey, msg);
      socket.send(msg);
      return true;
    };
    function authenticate(ws: WebSocket) {
      socket = ws;
      version = -1;
    }
    function onControl({ review,accepted }: any) {
      if (!review) return;
      version = review.version;
      reviewStatus(false);
      const saved = localStorage.getItem(pendingKey);
      if (saved) {
        const pending = JSON.parse(saved);
        if (!(accepted && pending.requestId===accepted) && review.value !== pending.value) {
          if (version === pending.version) {
            socket!.send(saved);
            return;
          }
          localStorage.setItem(reviewKey + ":conflict:" + Date.now(), saved);
          notice("Another reviewer changed this discussion. Your draft was saved locally. Reopen comments to review.");
        }
        localStorage.removeItem(pendingKey);
      }
      // Acknowledging our own write must not replace the focused composer.
      if ((review.value || null) === localStorage.getItem(reviewKey)) return;
      if (review.value) localStorage.setItem(reviewKey, review.value);
      else localStorage.removeItem(reviewKey);
      window.dispatchEvent(new StorageEvent("storage", { key: reviewKey }));
    }
    if (!token) {
      globals.agentBoardSync = connectBoard(api, board, socketUrl, fit, notice, authenticate, onControl, reviewStatus);
      return;
    }
    connectGateway(api, board, socketUrl, token, fit, authenticate, onControl, (s: any) => {
      if (current !== url) return;
      const el = document.getElementById("status")!;
      const problem = s.recoveryError || s.conflict || s.warning || s.error;
      el.dataset.live = String(s.phase === "synced" && !s.pending && !problem);
      el.textContent = problem || (s.pending ? s.pending + " pending" : s.phase === "synced" ? "Live" : s.phase);
      el.title = el.textContent!;
      if (!s.connected) reviewStatus(true);
      if (s.phase === "blocked") {
        version = -1;
        globals.agentComments?.stop();
        notice(s.error);
      }
      document.getElementById("editor")!.inert = s.rev === null || s.phase === "blocked";
    });
  }
  function comment(id?: string) {
    if (!api || globals.agentBoardSync?.status.phase === "blocked") return;
    window.toggleAgentComments(reviewScope, id);
  }
  function Board() {
    const theme = useBoardTheme();
    const [ready, setReady] = React.useState(false);
    return (
      <React.Fragment>
        <Header onBack={nav.back} onFit={fitAll} onComments={() => comment()}>
          {ready ? (
            <Contents board={board} api={api} register={registerContents} fit={fit} />
          ) : (
            <strong>{board}</strong>
          )}
        </Header>
        <div id="notice" hidden role="alert" />
        <div id="editor" inert>
          <Excalidraw
            onPointerUpdate={({ pointer }) => globals.agentBoardSync?.pointer?.(pointer)}
            onInitialize={(editor) => {
              connect(editor);
              setReady(true);
            }}
            theme={theme}
            handleKeyboardGlobally={true}
          />
        </div>
        {ready && <PhoneDock registerBack={nav.register} api={api} fit={fitAll} comment={comment} />}
      </React.Fragment>
    );
  }
  root.render(<Board key={link.url} />);
}
await nav.start();
