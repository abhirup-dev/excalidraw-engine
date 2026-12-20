// The shared v2 client session (docs/PLATFORM-PROPOSAL.md section 3.1, docs/PROTOCOL-v2.md): one board over one
// socket. It owns hello, subscribe (with `since` when it has a revision), chunked snapshots, resume, gap detection,
// reconnect with backoff, sending transactions and matching their acks, and the standard status object. Surfaces
// (web viewer, Herdr, CLI) never write their own WebSocket code. Runs in browsers and Bun: the WebSocket constructor
// and timers are injectable (tests drive a fake socket and fake time).
import { randomId } from "./id.ts";
import {
  type Cap,
  type ClientInfo,
  type DiagramBlock,
  type FileInfo,
  type Op,
  MAX_MESSAGE_BYTES,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  type Role,
  SERVER_MESSAGE_TYPES,
  type ServerMessage,
  serverMessageProblems,
} from "../src/protocol/index.ts";
import { Outbox, OutboxFullError, type PendingTx, type Recovery } from "./outbox.ts";

export type { PendingTx, Recovery } from "./outbox.ts";

export type SessionState =
  | "connecting"
  | "syncing"
  | "live"
  | "pending"
  | "offline"
  | "conflict"
  | "read-only"
  | "incompatible";

/** The standard status every surface shows (section 3.2 item 9). "live" only when nothing is waiting for an ack. */
export interface SessionStatus {
  readonly state: SessionState;
  readonly board: string;
  readonly epoch: string | null;
  readonly rev: number | null;
  /** Most recent acknowledgement in this epoch. */
  readonly lastAck: { readonly id: string; readonly rev: number } | null;
  /** Transactions sent or queued and not yet acknowledged. */
  readonly pending: number;
  readonly role: Role | null;
  readonly server: { readonly version: string; readonly instance: string } | null;
  /** Human-readable reason for offline, incompatible or conflict states. */
  readonly detail: string | null;
  /** When offline: how long until the next connection attempt. */
  readonly retryInMs: number | null;
  /** Set while the outbox cannot write to its storage: queued edits may not survive a reload. */
  readonly storageError: string | null;
}

export type Snapshot = Extract<ServerMessage, { type: "snapshot" }>;
export type Delta = Extract<ServerMessage, { type: "delta" }>;
export type Ack = Extract<ServerMessage, { type: "ack" }>;
export type Nack = Extract<ServerMessage, { type: "nack" }>;

/** A whole board state: what a snapshot (all parts) carries. */
export interface BoardState {
  readonly epoch: string;
  readonly rev: number;
  readonly elements: Snapshot["elements"];
  readonly blocks: readonly DiagramBlock[];
  readonly files: Readonly<Record<string, FileInfo>>;
  readonly comments: readonly unknown[];
}

/** The part of the WebSocket API the session uses. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface Backoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
  /** 0..1: each delay is scaled by a random factor in [1 - jitter, 1 + jitter]. */
  readonly jitter: number;
}

export interface SessionOptions {
  readonly create?: boolean;
  /** The engine's v2 endpoint, e.g. ws://host:3077/v2. */
  readonly url: string;
  readonly board: string;
  readonly client: ClientInfo;
  readonly token?: string;
  readonly caps?: readonly Cap[];
  /** Where the client's copy stands (from a cache): subscribe resumes from here. */
  readonly since?: { readonly epoch: string; readonly rev: number } | null;
  /** Unacknowledged transactions; memory-only unless given one opened on durable storage (Outbox.open). */
  readonly outbox?: Outbox;
  readonly socket?: (url: string) => SocketLike;
  readonly timers?: Timers;
  readonly backoff?: Partial<Backoff>;
  readonly random?: () => number;
  /** Clock for the resync window (default Date.now). */
  readonly now?: () => number;
  /** Something worth a log line that changes nothing (default console.warn): e.g. a message type this app does not know. */
  onWarning?(message: string): void;
  /** Flushes edits against the old epoch before a replacement snapshot settles the outbox. */
  onBeforeEpochChange?(): void;
  /** A whole new state replaces the client's copy (first sync, or resume was not possible). */
  onSnapshot?(state: BoardState, info: { readonly epochChanged: boolean }): void;
  /** Changes by others: live deltas and resume deltas (tx null). Apply outside local undo. */
  onDelta?(delta: Delta): void;
  onAck?(ack: Ack): void;
  onNack?(nack: Nack): void;
  /** A persisted edit left the queue locally without a server reply. Remove its optimistic overlay. */
  onOversize?(id: string): void;
  onStatus?(status: SessionStatus): void;
  /** Queued edits were not replayed (made against an older epoch, or too large for the engine): saved as a recovery record. Tell the user. */
  onRecovery?(recovery: Recovery): void;
  /** Presence, camera, history and other board messages the session does not interpret. */
  onMessage?(msg: ServerMessage): void;
}

const DEFAULT_BACKOFF: Backoff = { initialMs: 500, maxMs: 15_000, factor: 2, jitter: 0.2 };
/**
 * Resyncs closer together than RESYNC_WINDOW_MS count as one run. The first resync of a run is immediate, later ones
 * wait the backoff delay, and a run longer than MAX_RESYNCS means the engine keeps sending what this app cannot
 * apply (version skew): the session goes incompatible instead of looping on full snapshots.
 */
export const MAX_RESYNCS = 5;
export const RESYNC_WINDOW_MS = 60_000;
const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
const OPEN = 1;

/**
 * A transaction too large to send: over MAX_MESSAGE_BYTES once serialized as the frame the engine receives,
 * envelope included. Nothing was queued; the engine would close the socket on it after every reconnect.
 */
export class TxTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(
      `Transaction too large for the engine: ${bytes} bytes, at most ${MAX_MESSAGE_BYTES}. ` +
        "Split the change into smaller transactions.",
    );
  }
}

/**
 * UTF-8 bytes of a frame, as the engine counts them (not UTF-16 units: "é" is two). The encoder is made per call,
 * as client/outbox.ts does: Herdr's runtime installs TextEncoder before the first edit, not before this import.
 */
const frameBytes = (wire: string) => new TextEncoder().encode(wire).length;
/** The largest `ifRev` a guarded replay can add to a frame, so the size known at enqueue is the size sent. */
const MAX_REV = Number.MAX_SAFE_INTEGER;

export class Session {
  private readonly opts: SessionOptions;
  private readonly outbox: Outbox;
  private readonly timers: Timers;
  private readonly backoff: Backoff;
  private ws: SocketLike | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: unknown = null;
  private idleTimer: unknown = null;
  private resyncTimer: unknown = null;
  /** Resyncs in the current run (see MAX_RESYNCS) and when the last one was. */
  private resyncs = 0;
  private lastResync = Number.NEGATIVE_INFINITY;
  /** Unknown message types already logged. */
  private readonly unknownTypes = new Set<string>();
  private epoch: string | null;
  private rev: number | null;
  private lastAck: SessionStatus["lastAck"] = null;
  private role: Role | null = null;
  private server: SessionStatus["server"] = null;
  private state: SessionState = "offline";
  private detail: string | null = null;
  private retryInMs: number | null = null;
  /** Between sub and its answer (snapshot or resume delta): live deltas are covered by the answer and dropped. */
  private syncing = false;
  private parts: Snapshot[] = [];
  /** Sent on this connection and not yet answered. */
  private readonly inFlight = new Set<string>();

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.outbox = opts.outbox ?? Outbox.memory();
    this.outbox.onStorageError = () => this.emit();
    this.timers = opts.timers ?? realTimers;
    this.backoff = { ...DEFAULT_BACKOFF, ...opts.backoff };
    this.epoch = opts.since?.epoch ?? null;
    this.rev = opts.since?.rev ?? null;
  }

  /** Transactions not yet acknowledged, in send order (a surface overlays them on what the engine sends). */
  get pending(): readonly PendingTx[] {
    return this.outbox.list();
  }

  get status(): SessionStatus {
    return {
      state: this.state,
      board: this.opts.board,
      epoch: this.epoch,
      rev: this.rev,
      lastAck: this.lastAck,
      pending: this.outbox.list().length,
      role: this.role,
      server: this.server,
      detail: this.detail,
      retryInMs: this.retryInMs,
      storageError: this.outbox.storageError,
    };
  }

  start(initial?: BoardState): void {
    if (!this.stopped) return;
    if (initial) {
      if (initial.epoch !== this.epoch) this.lastAck = null;
      this.epoch = initial.epoch;
      this.rev = initial.rev;
      this.settle();
    }
    this.stopped = false;
    this.resyncs = 0;
    // Start the socket handshake while the editor paints the cached scene.
    // Socket events run after this synchronous snapshot callback returns.
    this.connect();
    if (initial) this.opts.onSnapshot?.(initial, { epochChanged: false });
  }

  stop(): void {
    this.stopped = true;
    this.timers.clear(this.retryTimer);
    this.timers.clear(this.idleTimer);
    this.timers.clear(this.resyncTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close(1000, "stopped");
    }
    this.setState("offline", "stopped");
  }

  /**
   * Queues one transaction and sends it when the session is synced. Returns its id (generated unless given; reuse
   * an id only to resend the same transaction). Throws in read-only and incompatible states.
   */
  transact(ops: readonly Op[], opt: { id?: string; ifRev?: number; undoGroup?: string } = {}): string {
    if (this.state === "read-only" && !this.outbox.full) throw new Error("This board is read-only for this session");
    if (this.state === "incompatible") throw new Error(this.detail ?? "Incompatible engine");
    const tx: PendingTx = {
      id: opt.id ?? randomId(),
      ops,
      ...(opt.ifRev === undefined ? {} : { ifRev: opt.ifRev }),
      ...(opt.undoGroup === undefined ? {} : { undoGroup: opt.undoGroup }),
    };
    // Checked before it is queued, as the frame it will be: the engine closes the socket on a frame over
    // MAX_MESSAGE_BYTES, so the queue could never get past one. A guarded outbox replays with `ifRev`.
    const bytes = frameBytes(this.frame(tx, this.outbox.guardedReplay ? MAX_REV : undefined));
    if (bytes > MAX_MESSAGE_BYTES) throw new TxTooLargeError(bytes);
    try {
      this.outbox.add(tx, this.epoch);
    } catch (e) {
      if (e instanceof OutboxFullError) this.refresh();
      throw e;
    }
    if (this.isSynced()) this.sendTx(tx);
    this.refresh();
    return tx.id;
  }

  /** Sends a board message the session does not manage (presence, undo, redo). Dropped when not synced. */
  sendBoardMessage(msg: { type: "presence" | "undo" | "redo"; [k: string]: unknown }): void {
    if (this.isSynced()) this.raw({ ...msg, board: this.opts.board });
  }

  private isSynced(): boolean {
    return !!this.ws && this.ws.readyState === OPEN && this.role !== null && !this.syncing && this.rev !== null;
  }

  private connect(): void {
    if (this.stopped) return;
    this.retryInMs = null;
    this.setState("connecting", null);
    let ws: SocketLike;
    try {
      ws = this.opts.socket ? this.opts.socket(this.opts.url) : (new WebSocket(this.opts.url) as unknown as SocketLike);
    } catch (e) {
      this.lost(String(e));
      return;
    }
    this.ws = ws;
    this.role = null;
    this.syncing = false;
    this.parts = [];
    this.inFlight.clear();
    ws.onopen = () => {
      this.raw({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        client: this.opts.client,
        ...(this.opts.token ? { token: this.opts.token } : {}),
        ...(this.opts.caps?.length ? { caps: this.opts.caps } : {}),
      });
      this.touch();
    };
    ws.onmessage = (ev) => this.receive(ev.data);
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.lost(ev.reason || `connection closed (${ev.code})`);
    };
  }

  /** The connection is gone: offline, and (unless stopped or incompatible) a retry after the backoff delay. */
  private lost(detail: string): void {
    this.timers.clear(this.idleTimer);
    this.timers.clear(this.resyncTimer);
    this.role = null;
    this.syncing = false;
    this.inFlight.clear();
    if (this.stopped || this.state === "incompatible") return;
    const delay = this.delay(this.attempt);
    this.attempt++;
    this.retryInMs = delay;
    this.setState("offline", detail);
    this.retryTimer = this.timers.set(() => this.connect(), delay);
  }

  /** The backoff delay before retry number `attempt` (0-based), jitter included. */
  private delay(attempt: number): number {
    const b = this.backoff;
    const base = Math.min(b.maxMs, b.initialMs * b.factor ** attempt);
    const jitter = 1 + ((this.opts.random ?? Math.random)() * 2 - 1) * b.jitter;
    return Math.round(base * jitter);
  }

  /** No message for two ping intervals: the connection is dead even if the socket has not noticed. */
  private touch(): void {
    this.timers.clear(this.idleTimer);
    this.idleTimer = this.timers.set(() => this.ws?.close(4000, "no messages from the engine"), PING_INTERVAL_MS * 2);
  }

  /** Sends `msg`, or a frame already serialized (one that was measured). */
  private raw(msg: object | string): void {
    if (this.ws?.readyState === OPEN) this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  /** The frame the engine receives for `tx`: the envelope, the guard when there is one, then the transaction. */
  private frame(tx: PendingTx, ifRev?: number): string {
    return JSON.stringify({ type: "tx", board: this.opts.board, ...(ifRev === undefined ? {} : { ifRev }), ...tx });
  }

  private readonly replaying = new Set<string>();

  private preserveReplay(reason = "Newer work conflicts with recovered edits") {
    this.inFlight.clear();
    this.replaying.clear();
    this.outbox.requireRecovery();
    this.settle();
    this.resync(reason);
  }

  private sendPending(): void {
    // Reverting an overlay can capture a fresh editor change. Finish dispatching
    // earlier queued writes before letting that change enter the session.
    const rejected: string[] = [];
    for (const tx of this.outbox.list()) this.sendTx(tx, rejected);
    for (const id of rejected) this.opts.onOversize?.(id);
  }

  private sendTx(tx: PendingTx, rejected?: string[]): void {
    if (this.replaying.size && this.outbox.list()[0] !== tx) return;
    if (this.inFlight.has(tx.id)) return;
    const replay = this.replaying.has(tx.id);
    // Serialized once: the bytes checked here are the bytes sent. Guarded replay sends one at a time, so the
    // queue reaches an oversized transaction only here (queued before the check in transact(), or grown by the guard).
    const wire = this.frame(tx, replay && this.rev !== null ? this.rev : undefined);
    if (frameBytes(wire) > MAX_MESSAGE_BYTES) return this.recoverOversize(tx, rejected);
    this.inFlight.add(tx.id);
    const socket = this.ws;
    this.outbox.sendWhenOwned(
      () => {
        if (this.ws === socket && this.inFlight.has(tx.id) && this.isSynced() && this.outbox.list().includes(tx))
          this.raw(wire);
      },
      replay ? tx : undefined,
      () => {
        if (this.ws === socket && this.inFlight.has(tx.id)) this.preserveReplay();
      },
    );
  }

  /**
   * A queued transaction is too large for the engine. Sent, it would close the socket and be back after every
   * reconnect. It is never sent and never acknowledged: it leaves the queue as a recovery record, and the caller's
   * replay goes on to what follows it.
   */
  private recoverOversize(tx: PendingTx, rejected?: string[]): void {
    this.replaying.delete(tx.id);
    if (this.epoch === null) return;
    const saved = this.outbox.recover(tx.id, this.epoch);
    if (!saved) return;
    if (rejected) rejected.push(tx.id);
    else this.opts.onOversize?.(tx.id);
    saved.then(
      (r) => this.opts.onRecovery?.(r),
      () => {},
    );
  }

  private subscribe(): void {
    this.syncing = true;
    this.parts = [];
    this.setState("syncing", null);
    const since = this.epoch !== null && this.rev !== null ? { epoch: this.epoch, rev: this.rev } : undefined;
    this.raw({
      type: "sub",
      board: this.opts.board,
      ...(this.opts.create ? { create: true } : {}),
      ...(since ? { since } : {}),
    });
  }

  /**
   * The board is in step with the engine: drop (into a recovery record) edits made against another epoch, resend
   * the rest of the outbox in order with the original ids, then report status.
   */
  private synced(): void {
    this.syncing = false;
    this.attempt = 0;
    this.settle();
    if (this.role === "view" || this.role === "comment") {
      this.setState("read-only", null);
      return;
    }
    this.replaying.clear();
    if (this.outbox.guardedReplay) for (const tx of this.outbox.list()) this.replaying.add(tx.id);
    this.sendPending();
    this.refresh();
  }

  /** Moves edits made against another epoch out of the outbox into a recovery record (no-op otherwise). */
  private settle(epoch = this.epoch): void {
    const recovered = epoch === null ? null : this.outbox.settle(epoch);
    recovered?.then(
      (r) => this.opts.onRecovery?.(r),
      () => {},
    );
  }

  /**
   * A gap or an invalid message: resubscribe from the last applied revision. Live deltas are dropped until the
   * answer. Repeated resyncs back off, and too many in a row make the session incompatible (MAX_RESYNCS).
   */
  private resync(why: string): void {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.lastResync > RESYNC_WINDOW_MS) this.resyncs = 0;
    this.lastResync = now;
    this.resyncs++;
    this.detail = why;
    this.inFlight.clear();
    this.syncing = true;
    this.timers.clear(this.resyncTimer);
    if (this.resyncs > MAX_RESYNCS) {
      this.setState(
        "incompatible",
        `The engine keeps sending what this app cannot apply (${why}). Update this app or the engine.`,
      );
      this.ws?.close(4000, "incompatible");
      return;
    }
    if (this.resyncs === 1) return this.subscribe();
    this.setState("syncing", why);
    this.resyncTimer = this.timers.set(
      () => {
        this.resyncTimer = null;
        if (this.ws) this.subscribe();
      },
      this.delay(this.resyncs - 2),
    );
  }

  private receive(data: unknown): void {
    this.touch();
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(data)) as ServerMessage;
    } catch {
      return this.resync("unreadable message from the engine");
    }
    const type = (msg as { type?: unknown } | null)?.type;
    if (typeof type === "string" && !SERVER_MESSAGE_TYPES.includes(type)) {
      // A newer engine's message: nothing this app needs to act on. Logged once per type.
      if (!this.unknownTypes.has(type)) {
        this.unknownTypes.add(type);
        (this.opts.onWarning ?? console.warn)(`Ignoring message type ${JSON.stringify(type)} from the engine`);
      }
      return;
    }
    if (serverMessageProblems(msg).length) {
      if (this.role !== null) this.resync("invalid message from the engine");
      return;
    }
    if ("board" in msg && msg.board !== this.opts.board) return;
    switch (msg.type) {
      case "welcome":
        this.role = msg.role;
        this.server = msg.server;
        return this.subscribe();
      case "error":
        if (msg.code === "too_large") {
          // The peer may enforce a smaller limit. It did not identify a transaction.
          this.setState("incompatible", msg.message);
          this.ws?.close();
          return;
        }
        if (msg.code === "protocol_unsupported") {
          const older = PROTOCOL_VERSION < (msg.min ?? PROTOCOL_VERSION) ? "this app" : "the engine";
          this.setState(
            "incompatible",
            `Protocol mismatch: this app speaks ${PROTOCOL_VERSION}, the engine ${msg.min}-${msg.max}. Update ${older}.`,
          );
          this.ws?.close();
          return;
        }
        if (msg.code === "not_found" || msg.code === "invalid_board" || msg.code === "unauthorized") {
          // Retrying cannot help: halt until the surface calls start() again (new token, other board).
          this.stopped = true;
          this.timers.clear(this.idleTimer);
          this.timers.clear(this.resyncTimer);
          this.outbox.requireRecovery();
          this.settle(this.epoch ?? this.outbox.epoch);
          this.setState("read-only", `${msg.code}: ${msg.message}`);
          this.ws?.close();
          return;
        }
        this.detail = `${msg.code}: ${msg.message}`;
        return;
      case "snapshot":
        return this.snapshotPart(msg);
      case "delta":
        return this.delta(msg);
      case "ack":
        return this.ack(msg);
      case "nack":
        this.inFlight.delete(msg.id);
        if (msg.retryable) {
          // Nothing was applied; the transaction stays queued and is resent (same id) after a reconnect.
          this.ws?.close(4000, "engine asked to retry");
          return;
        }
        if (msg.code === "invalid" && msg.message.startsWith("Missing image file ")) {
          this.opts.onNack?.(msg);
          return this.preserveReplay(msg.message);
        }
        if (this.replaying.has(msg.id)) return this.preserveReplay();
        this.outbox.remove(msg.id);
        this.opts.onNack?.(msg);
        if (msg.code === "precondition_failed" || msg.code === "forbidden") this.setState("conflict", msg.message);
        else this.refresh();
        return;
      case "ping":
        this.raw({ type: "pong", ...(msg.t === undefined ? {} : { t: msg.t }) });
        return;
      case "pong":
        return;
      default:
        this.opts.onMessage?.(msg);
    }
  }

  private snapshotPart(msg: Snapshot): void {
    if (msg.part === 1) this.parts = [];
    if (this.parts.length !== msg.part - 1) return this.resync("snapshot parts out of order");
    this.parts.push(msg);
    if (msg.part < msg.parts) return;
    const first = this.parts[0] as Snapshot;
    const state: BoardState = {
      epoch: first.epoch,
      rev: first.rev,
      elements: this.parts.flatMap((p) => p.elements),
      blocks: first.blocks,
      files: first.files,
      comments: first.comments,
    };
    this.parts = [];
    const epochChanged = this.epoch !== null && this.epoch !== state.epoch;
    if (epochChanged) {
      this.syncing = true;
      this.inFlight.clear();
      this.opts.onBeforeEpochChange?.();
      this.lastAck = null;
    }
    this.epoch = state.epoch;
    this.rev = state.rev;
    // Edits made against another epoch leave the outbox before the surface sees the new state.
    this.settle();
    this.opts.onSnapshot?.(state, { epochChanged });
    this.synced();
  }

  private delta(msg: Delta): void {
    if (msg.tx === null) {
      // A resume answer: everything after `from`, as current states. Applicable whenever it starts at or before us.
      if (this.rev === null || msg.from > this.rev) return this.resync("resume delta from the future");
      this.rev = msg.rev;
      this.opts.onDelta?.(msg);
      if (this.syncing) this.synced();
      else this.emit();
      return;
    }
    if (this.syncing || this.rev === null) return;
    if (msg.from < this.rev) return; // already covered
    if (msg.from > this.rev) return this.resync(`missed revisions ${this.rev + 1}-${msg.from}`);
    this.rev = msg.rev;
    this.opts.onDelta?.(msg);
    this.emit();
  }

  private ack(msg: Ack): void {
    this.inFlight.delete(msg.id);
    this.outbox.remove(msg.id);
    this.lastAck = { id: msg.id, rev: msg.rev };
    this.opts.onAck?.(msg);
    if (!msg.duplicate && !this.syncing && this.rev !== null) {
      if (msg.rev - 1 === this.rev) this.rev = msg.rev;
      else if (msg.rev - 1 > this.rev) return this.resync(`missed revisions ${this.rev + 1}-${msg.rev - 1}`);
    }
    if (this.replaying.delete(msg.id) && this.isSynced()) this.sendPending();
    this.refresh();
  }

  /** live, pending or read-only, from the outbox (when connected and synced). */
  private refresh(): void {
    if (!this.isSynced() || this.state === "conflict") {
      this.emit();
      return;
    }
    if (this.role === "view" || this.role === "comment") return this.setState("read-only", null);
    if (this.outbox.full) {
      const { ops, bytes } = this.outbox.size;
      return this.setState(
        "read-only",
        `Outbox full: ${ops} ops (${Math.round(bytes / 1024)} KB) waiting for the engine`,
      );
    }
    this.setState(this.outbox.list().length ? "pending" : "live", null);
  }

  /** Leaves the conflict state once the surface has dealt with the nack. */
  resolveConflict(): void {
    if (this.state !== "conflict") return;
    this.state = "live";
    this.refresh();
  }

  private setState(state: SessionState, detail: string | null): void {
    this.state = state;
    this.detail = detail;
    if (state !== "offline") this.retryInMs = null;
    this.emit();
  }

  private emit(): void {
    this.opts.onStatus?.(this.status);
  }
}
