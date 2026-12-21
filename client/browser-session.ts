// One durable session per open editor. Hosts provide the UI and the editor adapter.
import { randomId } from "./id.ts";
import { MAX_SLOTS, outboxKey, type Outbox } from "./outbox.ts";
import { IndexedDbStorage } from "./outbox-idb.ts";
import { watchAbandoned } from "./recover-outbox.ts";
import { Session, type SessionStatus, type SessionOptions, type BoardState, type Recovery } from "./session.ts";
import type { ExcalidrawBinding } from "./excalidraw-binding.ts";

export function editingBlocked({ rev, state }: SessionStatus) {
  return rev === null || state === "read-only" || state === "incompatible";
}

export function browserSession(
  opts: Pick<SessionOptions, "url" | "board" | "caps" | "onMessage" | "onStatus" | "onRecovery" | "onAck" | "onDelta"> & {
    viewOnly?: boolean;
    ephemeral?: boolean;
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
  const key = outboxKey(url, board);
  const storage = opts.ephemeral || opts.viewOnly ? undefined : new IndexedDbStorage();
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
    if (box) void box.close().finally(() => storage?.close());
  }
  async function start() {
    // A display-only iframe never claims or replays an editor's drafts.
    let id = randomId();
    if (storage) {
      id = localStorage.getItem("agentboards:install") ?? id;
      localStorage.setItem("agentboards:install", id);
      box = await storage.claim(key);
    }
    const client = { id, kind, version };
    const initial = await opts.loading;
    if (stopped) {
      await box?.close();
      storage?.close();
      return;
    }
    const onRecovery = (record: Recovery) => {
      if (opts.onRecovery) opts.onRecovery(record);
      else {
        const message =
          record.reason === "too_large"
            ? "An offline edit was too large to sync."
            : "Earlier edits may conflict with newer work.";
        notice(message + " Recovery copy saved at " + record.location);
      }
    };
    function recover() {
      if (!storage) return;
      stopRecovery = watchAbandoned({ url, board, client, onWarning: notice, onRecovery });
    }
    session = new Session({
      url,
      board,
      client,
      ...(box && { outbox: box }),
      ...(caps && { caps }),
      ...(onMessage && { onMessage }),
      ...(onStatus && { onStatus }),
      onRecovery,
      ...binding.handlers,
      onDelta(delta) {
        binding.handlers.onDelta?.(delta);
        opts.onDelta?.(delta);
      },
      onAck(ack) {
        binding.handlers.onAck?.(ack);
        opts.onAck?.(ack);
      },
      onSnapshot(state, info) {
        if (!fitted && opts.accept && !opts.accept(state)) {
          stop();
          return;
        }
        if (!opts.viewOnly && !fitted && opts.accept && session) {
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
    if (!opts.viewOnly && !opts.accept) binding.attach(session);
    session.start(initial);
    if (stopped) return;
    if (!opts.viewOnly && !opts.accept) recover();
    opts.ready?.();
  }
  void start().catch((error) => {
    if (!stopped) notice(String(error));
    stop();
    if (!box) storage?.close();
  });
  return {
    get status() {
      return session?.status ?? { state: "connecting" as const };
    },
    async recoveries(): Promise<Omit<Recovery, "location">[]> {
      if (!storage) return [];
      const keys = new Set(Array.from({ length: MAX_SLOTS }, (_, i) => (i === 0 ? key : `${key}#${i + 1}`)));
      const reader = new IndexedDbStorage();
      try {
        return (await reader.recoveries()).filter((record) => keys.has(record.key));
      } finally {
        reader.close();
      }
    },
    send(message: Parameters<Session["sendBoardMessage"]>[0]) {
      session?.sendBoardMessage(message);
    },
    stop,
  };
}
