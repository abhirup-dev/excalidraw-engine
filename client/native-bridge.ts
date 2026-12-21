import type { Actions, State } from "./annotations/panel-types";

// The native inspector replaces just the panel. The web editor owns selection,
// pins, comment operations, drafts pending delivery and the discussion socket.
type PanelMessage = { sections: { id: string; title: string }[] } | { ready: true; toolbar: boolean } | { link: string } | (State & { labels: Record<string, string> });
type Host = {
  webkit?: { messageHandlers?: { boardComments?: { postMessage(value: PanelMessage): void } } };
  boardPanel?: Actions;
  toggleBoardPanel?: () => void;
  toggleBoardLibrary?: () => boolean;
  boardNativeToolbar?: boolean;
  goToBoardSection?: (id: string) => void;
  fitBoard?: () => boolean;
  showBoardSync?: () => boolean;
  toggleBoardShare?: () => boolean;
};
const host = globalThis as typeof globalThis & Host;
export const nativeComments = host.webkit?.messageHandlers?.boardComments;

export const nativeToolbar = !!nativeComments && host.boardNativeToolbar === true;
if (nativeToolbar) document.documentElement.classList.add("native-toolbar");

export function registerSections(sections: readonly { id: string; title: string }[], go: (id: string) => void) {
  if (!nativeToolbar) return;
  host.goToBoardSection = go;
  nativeComments?.postMessage({ sections: sections.map(({ id, title }) => ({ id, title })) });
  return () => { delete host.goToBoardSection; };
}

export function registerShare(toggle: () => boolean) {
  if (!nativeComments) return;
  host.toggleBoardShare = toggle;
  return () => {
    delete host.toggleBoardShare;
  };
}

export function registerComments(toggle: () => void, library: () => void, fit: () => void) {
  if (!nativeComments) return;
  host.toggleBoardPanel = toggle;
  host.toggleBoardLibrary = () => {
    library();
    return true;
  };
  const toolbar = nativeToolbar;
  if (toolbar) {
    host.fitBoard = () => {
      fit();
      return true;
    };
    host.showBoardSync = () => {
      const trigger = document.querySelector<HTMLButtonElement>("header .sync-trigger");
      trigger?.click();
      return !!trigger;
    };
  }
  nativeComments.postMessage({ ready: true, toolbar });
}

export function nativePanel(actions: Actions) {
  host.boardPanel = actions;
  return {
    native: true,
    phone: () => false,
    sheetHeight: () => 0,
    back: actions.previous,
    addLink(id: string) {
      nativeComments?.postMessage({ link: id });
    },
    render(state: State) {
      const ids = state.threads.flatMap((t) => [...t.ids, ...t.messages.flatMap((m) => m.links)]);
      nativeComments?.postMessage({
        ...state,
        labels: Object.fromEntries([...new Set(ids)].map((id) => [id, actions.label(id)])),
      });
    },
    destroy() {
      if (host.boardPanel === actions) delete host.boardPanel;
    },
  };
}
