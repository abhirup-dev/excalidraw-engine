// One durable session per open editor. Hosts provide the UI and the editor adapter.
import { randomId } from "./id.ts";
import { outboxKey, slotKeys, type LeaseOptions, type Outbox } from "./outbox.ts";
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
    leases?: LeaseOptions;
    recoveryIntervalMs?: number;
  },
) {
  const { url, board, binding, notice, kind, version, caps, onMessage, onStatus } = opts;
  const key = outboxKey(url, board);
  const storage = opts.ephemeral || opts.viewOnly ? undefined : new IndexedDbStorage();
  let session: Session | undefined, box: Outbox | undefined;
  let stopRecovery: (() => void) | undefined;
  let stopped = false,
    fitted = false,
    attached = false;
  let otherPending = 0;
  let earlyStatus: SessionStatus | undefined;

  function mergedStatus(base: SessionStatus): SessionStatus {
    if (!otherPending) return base;
    return {
      ...base,
      state: base.state === "live" ? "pending" : base.state,
      pending: base.pending + otherPending,
    };
  }

  function emitStatus(base: SessionStatus) {
    if (stopped) return;
    onStatus?.(mergedStatus(base));
  }

  async function refreshOtherPending() {
    if (stopped || !storage || !box) return;
    let count: number;
    try {
      count = await storage.pendingCount(key, box.key);
    } catch {
      return;
    }
    if (stopped || count === otherPending) return;
    otherPending = count;
    if (session) emitStatus(session.status);
    else if (earlyStatus) {
      earlyStatus = mergedStatus({ ...earlyStatus, pending: box.list().length });
      onStatus?.(earlyStatus);
    }
  }

  type EventSourceLike = {
    addEventListener?(type: string, fn: (event: { persisted?: boolean }) => void): void;
    removeEventListener?(type: string, fn: (event: { persisted?: boolean }) => void): void;
  };
  type DocumentLike = EventSourceLike & { visibilityState?: string };
  const host = globalThis as { document?: DocumentLike; window?: EventSourceLike };

  const onVisibility = () => {
    if (host.document?.visibilityState === "hidden") binding.flush();
  };
  const onPageHide = (event: { persisted?: boolean }) => {
    if (event?.persisted) binding.flush();
    else stop();
  };
  host.document?.addEventListener?.("visibilitychange", onVisibility);
  host.window?.addEventListener?.("pagehide", onPageHide);

  function stop() {
    if (stopped) return;
    stopped = true;
    host.document?.removeEventListener?.("visibilitychange", onVisibility);
    host.window?.removeEventListener?.("pagehide", onPageHide);
    binding.stop();
    session?.stop();
    stopRecovery?.();
    if (box) void box.close().finally(() => storage?.close());
  }
  async function start() {
    // A display-only iframe never claims or replays an editor's drafts.
    let id = randomId();
    if (storage) {
      try {
        id = localStorage.getItem("agentboards:install") ?? id;
        localStorage.setItem("agentboards:install", id);
      } catch {
        // Restricted storage: keep the generated install id for this session.
      }
      box = await storage.claim(key, opts.leases);
      if (stopped) {
        await box.close();
        storage.close();
        return;
      }
      otherPending = await storage.pendingCount(key, box.key).catch(() => 0);
      if (stopped) {
        await box.close();
        storage.close();
        return;
      }
      const ownPending = box.list().length;
      if (ownPending + otherPending > 0) {
        earlyStatus = mergedStatus({
          state: "connecting",
          board,
          epoch: null,
          rev: null,
          lastAck: null,
          pending: ownPending,
          role: null,
          server: null,
          detail: null,
          retryInMs: null,
          storageError: box.storageError,
        });
        onStatus?.(earlyStatus);
      }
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
      stopRecovery = watchAbandoned(
        {
          url,
          board,
          client,
          onWarning: notice,
          onRecovery,
          onChange: () => void refreshOtherPending(),
        },
        undefined,
        opts.leases,
        opts.recoveryIntervalMs,
      );
    }
    session = new Session({
      url,
      board,
      client,
      ...(box && { outbox: box }),
      ...(caps && { caps }),
      ...(onMessage && { onMessage }),
      onStatus(s) {
        emitStatus(s);
        if (otherPending > 0 && (s.state === "live" || s.state === "offline")) void refreshOtherPending();
      },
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
        binding.handlers.onSnapshot?.(state, info);
        // Attach only once the first server snapshot establishes board state,
        // preventing offline editor changes from mutating unknown state.
        if (!opts.viewOnly && !attached && session) {
          attached = true;
          binding.attach(session);
          if (opts.accept) recover();
        }
        if (!fitted && !stopped) {
          fitted = true;
          opts.fit();
        }
      },
    });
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
      return session ? mergedStatus(session.status) : (earlyStatus ?? { state: "connecting" as const });
    },
    async recoveries(): Promise<Omit<Recovery, "location">[]> {
      if (!storage) return [];
      const keys = new Set(slotKeys(key));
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
