import { nativeComments } from "../client/annotations/native-panel";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { flushSync } from "react-dom";

type BackHandler = () => boolean;
type Routes = {
  current: () => string;
  open: (url: string) => void;
  home: () => void;
};

// The sheet and editor own their transient state. History owns only URLs,
// never drawing snapshots, unsent drafts, or extra copies of access codes.
export function navigation(routes: Routes) {
  const native = Capacitor.isNativePlatform();
  let section: BackHandler | undefined;
  let editor: BackHandler | undefined;

  function unwind() {
    if (window.agentComments?.visible) {
      window.agentComments.back();
      return true;
    }
    let consumed = false;
    // A second hardware press can arrive before React's normal batched commit.
    flushSync(() => {
      consumed = editor?.() ?? false;
    });
    return consumed || section?.() || false;
  }

  function back() {
    if (!routes.current()) {
      if (native) void App.minimizeApp();
      return;
    }
    if (unwind()) return;
    if (native) routes.home();
    else history.back();
  }

  function open(url: string) {
    if (!native && routes.current() !== url) history.pushState({ board: true }, "", url);
    routes.open(url);
  }

  async function start() {
    if (native) {
      await App.addListener("backButton", back);
      await App.addListener("appUrlOpen", ({ url }) => routes.open(url));
      const first = await App.getLaunchUrl();
      if (!routes.current()) routes.open(first?.url ?? "");
      return;
    }

    routes.open(location.href);
    // The Mac sidebar owns navigation and keeps one URL per board tab.
    if (nativeComments) return;
    // A direct board link also needs a launcher underneath. Reuse it on reload.
    if (routes.current() && !history.state?.board) {
      history.replaceState(null, "", "/");
      history.pushState({ board: true }, "", routes.current());
    }
    window.addEventListener("popstate", () => {
      const board = routes.current();
      if (location.pathname === "/" && board) {
        // Consume one UI layer without tearing down the live socket. Replacing
        // the forward entry bounds history even across repeated open/close.
        if (unwind()) history.pushState({ board: true }, "", board);
        else routes.home();
      } else if (location.href !== board) routes.open(location.href);
    });
    window.addEventListener("hashchange", () => {
      if (location.href !== routes.current()) routes.open(location.href);
    });
  }
  return {
    start,
    open,
    back,
    registerSection(handler: BackHandler) {
      section = handler;
      return () => {
        if (section === handler) section = undefined;
      };
    },
    register(handler: BackHandler) {
      editor = handler;
      return () => {
        if (editor === handler) editor = undefined;
      };
    },
  };
}
