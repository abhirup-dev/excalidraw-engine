import type { Actions, State } from "./comment-panel";

// The native inspector replaces just the panel. The web editor owns selection,
// pins, comment operations, drafts pending delivery and the discussion socket.
type Host = {
  webkit?: { messageHandlers?: { boardComments?: { postMessage(value: unknown): void } } };
  boardPanel?: Actions;
  toggleBoardPanel?: () => void;
  toggleBoardLibrary?: () => boolean;
  toggleBoardShare?: () => boolean;
};
const host = globalThis as typeof globalThis & Host;
export const nativeComments = host.webkit?.messageHandlers?.boardComments;

export function registerShare(toggle: () => boolean) {
  if (!nativeComments) return;
  host.toggleBoardShare = toggle;
  return () => { delete host.toggleBoardShare; };
}

export function registerComments(toggle: () => void, library: () => void) {
  if (!nativeComments) return;
  host.toggleBoardPanel = toggle;
  host.toggleBoardLibrary = () => {
    library();
    return true;
  };
  nativeComments.postMessage({ ready: true });
}

export function nativePanel(actions: Actions) {
  host.boardPanel = actions;
  return {
    native: true,
    phone: () => false,
    sheetHeight: () => 0,
    back: actions.previous,
    addLink(id: string) { nativeComments?.postMessage({ link: id }); },
    render(state: State) {
      const ids = state.threads.flatMap(t => [...t.ids, ...t.messages.flatMap(m => m.links)]);
      nativeComments?.postMessage({
        ...state,
        labels: Object.fromEntries([...new Set(ids)].map(id => [id, actions.label(id)])),
      });
    },
    destroy() {
      if (host.boardPanel === actions) delete host.boardPanel;
    },
  };
}
