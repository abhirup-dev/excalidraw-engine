import { nativeComments } from "./native-bridge";
type BackHandler = () => boolean;
type Routes = {
  current: () => string;
  open: (url: string) => void;
  home: () => void;
  comments?: () => { readonly visible: boolean; back(): void } | undefined;
};

// The sheet and editor own their transient state. History owns only URLs,
// never drawing snapshots, unsent drafts, or extra copies of access codes.
export function navigation(routes: Routes, native?: { minimize(): void; start(back: () => void): Promise<void> }) {
  let section: BackHandler | undefined;
  let editor: BackHandler | undefined;

  function unwind() {
    const comments = routes.comments?.();
    if (comments?.visible) {
      comments.back();
      return true;
    }
    return editor?.() || section?.() || false;
  }

  function back() {
    if (!routes.current()) {
      if (native) native.minimize();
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
      await native.start(back);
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
