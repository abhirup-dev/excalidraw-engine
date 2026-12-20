// One durable session per open editor. Hosts provide the UI and the editor adapter.
import { randomId } from "./id.ts";
import { outboxKey, type Outbox } from "./outbox.ts";
import { IndexedDbStorage } from "./outbox-idb.ts";
import { watchAbandoned } from "./recover-outbox.ts";
import { Session, type SessionOptions, type BoardState } from "./session.ts";
import type { ExcalidrawBinding } from "./excalidraw-binding.ts";

export function browserSession(
  opts: Pick<SessionOptions, "url" | "board" | "caps" | "onMessage" | "onStatus"> & {
    kind: string;
    version: string;
    binding: ExcalidrawBinding;
    notice: (message: string) => void;
    loading?: Promise<BoardState | undefined>;
    accept?: (state: BoardState) => boolean;
    fit: () => void;
    ready?: () => void;
  },
) {
  const { url, board, binding, notice, kind, version, caps, onMessage, onStatus } = opts;
  const storage = new IndexedDbStorage();
  let session: Session | undefined, box: Outbox | undefined;
  let stopRecovery: (() => void) | undefined;
  let stopped = false,
    fitted = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    binding.stop();
    session?.stop();
    stopRecovery?.();
    if (box) void box.close().finally(() => storage.close());
  }
  async function start() {
    const id = localStorage.getItem("agentboards:install") ?? randomId();
    localStorage.setItem("agentboards:install", id);
    const client = { id, kind, version };
    box = await storage.claim(outboxKey(url, board));
    const initial = await opts.loading;
    if (stopped) {
      await box.close();
      storage.close();
      return;
    }
    const onRecovery = (record: { location: string; reason?: string }) =>
      notice((record.reason === "too_large" ? "An offline edit was too large to sync." : "Earlier edits may conflict with newer work.") +
        " Recovery copy saved at " + record.location);
    function recover() {
      stopRecovery = watchAbandoned({ url, board, client, onWarning: notice, onRecovery });
    }
    session = new Session({
      url,
      board,
      client,
      outbox: box,
      ...(caps && { caps }),
      ...(onMessage && { onMessage }),
      ...(onStatus && { onStatus }),
      onRecovery,
      ...binding.handlers,
      onSnapshot(state, info) {
        if (!fitted && opts.accept && !opts.accept(state)) {
          stop();
          return;
        }
        if (!fitted && opts.accept && session) {
          binding.attach(session);
          recover();
        }
        binding.handlers.onSnapshot?.(state, info);
        if (!fitted && !stopped) {
          fitted = true;
          opts.fit();
        }
      },
    });
    if (!opts.accept) binding.attach(session);
    session.start(initial);
    if (stopped) return;
    if (!opts.accept) recover();
    opts.ready?.();
  }
  void start().catch((error) => {
    if (!stopped) notice(String(error));
    stop();
    if (!box) storage.close();
  });
  return {
    get status() {
      return session?.status ?? { state: "connecting" as const };
    },
    send(message: Parameters<Session["sendBoardMessage"]>[0]) {
      session?.sendBoardMessage(message);
    },
    stop,
  };
}
