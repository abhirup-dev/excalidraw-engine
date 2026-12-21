// Protocol v2 sessions on ws://<host>:<port>/v2 (docs/PROTOCOL-v2.md): hello/welcome, sub with a chunked snapshot,
// tx answered by ack or nack, deltas for everyone else's transactions. Board state, ordering and commits live in
// the Registry (src/sidecar/boards.ts); this file is the per-socket state machine.
//
// A snapshot is paced by the client's reading: one captured revision stays in memory until its parts have gone out.
// A reader that stops is closed with 4429 after STALLED_SNAPSHOT_PINGS without progress, checked on the ping.
import {
  AUTH_TIMEOUT_MS,
  CAPS,
  type ClientInfo,
  type ClientMessage,
  type ErrorCode,
  MAX_MESSAGE_BYTES,
  MIN_PROTOCOL_VERSION,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  type ServerMessage,
} from "../protocol/index.ts";
import { parseClientMessage } from "../protocol/socket-schema.ts";
import type { Registry, V2Sub } from "./boards.ts";

/** What a v2 session needs from its socket (Bun's ServerWebSocket fits). */
export interface V2Socket {
  /** Bun: bytes sent, -1 when queued under backpressure, 0 when dropped. */
  send(data: string): number;
  getBufferedAmount?(): number;
  close(code?: number, reason?: string): void;
}

/** WebSocket close codes per error (4000 + an HTTP-like status). */
const CLOSE: Record<ErrorCode, number> = {
  protocol_unsupported: 4426,
  bad_message: 4400,
  too_large: 4413,
  hello_required: 4400,
  unauthorized: 4401,
  invalid_board: 4404,
  not_found: 4404,
  not_subscribed: 4409,
  backpressure: 4429,
  internal: 4500,
};

/** Agents act as agents; everything else is a person at an editor. */
const actorKind = (kind: string) => (kind === "cli" || kind === "agent" ? "agent" : "human");

// Leave room for a full agent import burst after Bun first asks the session to wait for drain.
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_FRAMES = 2048;
// Pings without a written frame or a smaller socket buffer before a snapshot is abandoned (4429). A reader that
// moves at all keeps going; a drain signal on its own has moved nothing. A conforming client reconnects after two
// silent ping intervals on its own.
export const STALLED_SNAPSHOT_PINGS = 4;

/** Engine-wide v2 settings; the defaults are the sidecar's. */
export interface V2Options {
  /** Ping cadence in milliseconds (default PING_INTERVAL_MS). */
  readonly pingIntervalMs?: number;
}

class Session implements V2Sub {
  readonly id = crypto.randomUUID();
  readonly acked = new Map<string, number>();
  client: ClientInfo = { id: "", kind: "unknown" };
  actor: import("../protocol/ops.ts").Actor = { kind: "unknown" };
  caps: string[] = [];
  scope?: string;
  hello = false;
  closed = false;
  /** Frames are handled one at a time, in arrival order (a tx right after its sub waits for the snapshot). */
  private queue: Promise<void> = Promise.resolve();
  private queuedInputFrames = 0;
  private queuedInputBytes = 0;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private readonly pending: { data: string; bytes: number }[] = [];
  private pendingBytes = 0;
  /** One snapshot at a time. Only the ordinary frames already queued may go ahead of it. */
  private snapshot: { frames: Iterator<string>; preceding: number; resolve: () => void } | undefined;
  private backpressured = false;
  /** Output so far, and what the previous ping saw of it while a snapshot is in flight. */
  private written = 0;
  private stall: { written: number; buffered: number; silent: number } | undefined;

  constructor(
    private readonly ws: V2Socket,
    private readonly onTimeout: () => void,
    private readonly onClose: () => void,
    pingEveryMs = PING_INTERVAL_MS,
  ) {
    const auth = setTimeout(() => {
      if (!this.hello) this.onTimeout();
    }, AUTH_TIMEOUT_MS);
    const ping = setInterval(() => {
      this.message({ type: "ping", t: Date.now() });
      this.checkSnapshot();
    }, pingEveryMs);
    for (const t of [auth, ping]) (t as { unref?: () => void }).unref?.();
    this.timers.push(auth, ping as unknown as ReturnType<typeof setTimeout>);
  }

  send(data: string): void {
    if (this.closed) return;
    if (!this.backpressured && !this.snapshot) {
      this.write(data);
      return;
    }
    const bytes = Buffer.byteLength(data);
    if (this.pendingBytes + bytes > MAX_PENDING_BYTES || this.pending.length >= MAX_PENDING_FRAMES) {
      this.close(CLOSE.backpressure, "backpressure");
      return;
    }
    this.pending.push({ data, bytes });
    this.pendingBytes += bytes;
  }

  sendSnapshot(frames: Iterator<string>): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.queuedInputFrames > MAX_PENDING_FRAMES || this.queuedInputBytes > MAX_PENDING_BYTES) {
      this.close(CLOSE.backpressure, "backpressure");
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.snapshot = { frames, preceding: this.pending.length, resolve };
    this.stall = { written: this.written, buffered: this.nativeBuffered(), silent: 0 };
    this.flush();
    return promise;
  }

  enqueue(data: string | ArrayBuffer | Uint8Array, handle: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    // A client can keep writing while its snapshot waits for drain.
    if (
      this.snapshot &&
      (this.queuedInputFrames >= MAX_PENDING_FRAMES || this.queuedInputBytes + bytes > MAX_PENDING_BYTES)
    ) {
      this.close(CLOSE.backpressure, "backpressure");
      return Promise.resolve();
    }
    this.queuedInputFrames++;
    this.queuedInputBytes += bytes;
    this.queue = this.queue.then(() => {
      this.queuedInputFrames--;
      this.queuedInputBytes -= bytes;
      if (!this.closed) return handle();
    });
    return this.queue;
  }

  drain(): void {
    // Bun can signal drain after a partial write. Keep headroom for a whole frame.
    if (this.nativeBufferFull()) return;
    this.backpressured = false;
    this.flush();
  }

  private flush(): void {
    while (!this.closed && !this.backpressured) {
      const snapshot = this.snapshot;
      if (snapshot && snapshot.preceding === 0) {
        const part = snapshot.frames.next();
        if (part.done) this.finishSnapshot();
        else this.write(part.value);
        continue;
      }
      const next = this.pending.shift();
      if (!next) return;
      if (snapshot) snapshot.preceding--;
      this.pendingBytes -= next.bytes;
      this.write(next.data);
    }
  }

  /** One ping: a snapshot that has not moved since the previous ping is stalled; a few in a row end the session.
   * Only a frame written or a smaller socket buffer is movement: a drain that produced neither has moved nothing. */
  private checkSnapshot(): void {
    const stall = this.stall;
    if (!stall || this.closed) return;
    const buffered = this.nativeBuffered();
    const moved = this.written !== stall.written || buffered < stall.buffered;
    stall.written = this.written;
    stall.buffered = buffered;
    if (moved) stall.silent = 0;
    else if (++stall.silent >= STALLED_SNAPSHOT_PINGS) this.close(CLOSE.backpressure, "backpressure");
  }

  private write(data: string): void {
    this.written++;
    const sent = this.ws.send(data);
    if (sent === 0) {
      this.close(CLOSE.backpressure, "backpressure");
      return;
    }
    // Bun accepted the frame at -1. Drain resumes with the following frame.
    this.backpressured = sent === -1 || this.nativeBufferFull();
  }

  private nativeBuffered(): number {
    return this.ws.getBufferedAmount?.() ?? 0;
  }

  private nativeBufferFull(): boolean {
    return this.nativeBuffered() >= MAX_MESSAGE_BYTES;
  }

  message(m: ServerMessage): void {
    let wire = JSON.stringify(m);
    // Historical or HTTP receipts may exceed one frame. Resume supplied the current scene.
    // Keep the duplicate ack so the outbox can retire this edit and continue replay.
    if (m.type === "ack" && m.duplicate && Buffer.byteLength(wire) > MAX_MESSAGE_BYTES)
      wire = JSON.stringify({ ...m, results: [], elements: [], blocks: [] } satisfies ServerMessage);
    this.send(wire);
    if (!this.closed && m.type === "ack") this.acked.set(m.board, Math.max(m.rev, this.acked.get(m.board) ?? 0));
  }

  fail(code: ErrorCode, message: string, extra: { min?: number; max?: number; board?: string } = {}): void {
    if (this.closed) return;
    this.stop();
    const wire = JSON.stringify({ type: "error", code, message, ...extra } satisfies ServerMessage);
    if (this.ws.send(wire) === 0) this.ws.close(CLOSE.backpressure, "backpressure");
    else this.ws.close(CLOSE[code], code);
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    try {
      this.onClose();
    } finally {
      this.ws.close(code, reason);
    }
  }

  private finishSnapshot(): void {
    this.stall = undefined;
    this.snapshot?.resolve();
    this.snapshot = undefined;
  }

  stop(): void {
    this.closed = true;
    this.finishSnapshot();
    this.pending.length = 0;
    this.pendingBytes = 0;
    for (const t of this.timers) clearTimeout(t);
  }
}

export class V2Server {
  private readonly sessions = new WeakMap<V2Socket, Session>();

  constructor(
    private readonly boards: Registry,
    private readonly server: { readonly version: string; readonly instance: string },
    private readonly log: (msg: string) => void = () => {},
    private readonly options: V2Options = {},
  ) {}

  open(ws: V2Socket, tailscale?: string, scope?: string): void {
    const s: Session = new Session(
      ws,
      () => this.end(ws, s, "unauthorized", `No hello within ${AUTH_TIMEOUT_MS / 1000} s`),
      () => this.close(ws),
      this.options.pingIntervalMs,
    );
    if (scope) s.scope = scope;
    if (tailscale) s.actor = { ...s.actor, tailscale };
    this.sessions.set(ws, s);
  }

  close(ws: V2Socket): void {
    const s = this.sessions.get(ws);
    if (!s) return;
    s.stop();
    this.sessions.delete(ws);
    this.boards.v2Unsubscribe(s);
  }

  drain(ws: V2Socket): void {
    const s = this.sessions.get(ws);
    if (!s) return;
    try {
      s.drain();
    } catch (e) {
      this.log(`v2 ${s.client.id || s.id} drain failed: ${String(e)}`);
      s.close(CLOSE.internal, "internal");
    }
  }

  /** One frame from the client. Resolves when it (and every frame before it) has been handled. */
  message(ws: V2Socket, data: string | ArrayBuffer | Uint8Array): Promise<void> {
    const s = this.sessions.get(ws);
    return s?.enqueue(data, () => this.frame(ws, s, data)) ?? Promise.resolve();
  }

  private async frame(ws: V2Socket, s: Session, data: string | ArrayBuffer | Uint8Array): Promise<void> {
    const parsed = parseClientMessage(data);
    if (!parsed.ok) return this.end(ws, s, parsed.code, parsed.message);
    const m = parsed.msg;
    if (s.scope && (("board" in m && m.board !== s.scope) || (m.type === "sub" && m.create)))
      return this.end(ws, s, "unauthorized", "Outside the embedded board");
    if (!s.hello && m.type !== "hello") return this.end(ws, s, "hello_required", "Send hello first");
    try {
      await this.handle(ws, s, m);
    } catch (e) {
      this.log(`v2 ${s.client.id || s.id} ${m.type} failed: ${String(e)}`);
      this.end(ws, s, "internal", "Engine error");
    }
  }

  private end(ws: V2Socket, s: Session, code: ErrorCode, message: string, extra = {}): void {
    s.fail(code, message, extra);
    this.close(ws);
  }

  private async handle(ws: V2Socket, s: Session, m: ClientMessage): Promise<void> {
    switch (m.type) {
      case "hello": {
        if (s.hello) return this.end(ws, s, "hello_required", "hello was already sent");
        if (m.protocol < MIN_PROTOCOL_VERSION || m.protocol > PROTOCOL_VERSION)
          return this.end(ws, s, "protocol_unsupported", `This engine speaks protocol ${PROTOCOL_VERSION}`, {
            min: MIN_PROTOCOL_VERSION,
            max: PROTOCOL_VERSION,
          });
        s.hello = true;
        s.client = m.client;
        this.boards.registerClient(m.client);
        s.actor = { ...s.actor, kind: actorKind(m.client.kind), name: m.client.name || m.client.kind };
        // Only caps this engine implements are granted (paints follow).
        const implemented: readonly string[] = ["server-undo", "presence"];
        s.caps = (m.caps ?? []).filter((c) => (CAPS as readonly string[]).includes(c) && implemented.includes(c));
        s.message({
          type: "welcome",
          protocol: PROTOCOL_VERSION,
          server: this.server,
          session: s.id,
          role: "owner",
          caps: s.caps,
        });
        return;
      }
      case "sub":
        try {
          await this.boards.v2Subscribe(s, m.board, m.since, m.create);
          if (!s.closed && s.caps.includes("server-undo")) s.message(this.boards.v2History(s, m.board));
        } catch (e) {
          if (e instanceof Error && "status" in e && e.status === 404)
            return this.end(ws, s, "not_found", e.message, { board: m.board });
          return this.end(ws, s, "invalid_board", e instanceof Error ? e.message : String(e), { board: m.board });
        }
        return;
      case "unsub":
        this.boards.v2Unsubscribe(s, m.board);
        return;
      case "tx":
        if (!this.boards.v2Subscribed(s, m.board))
          return this.end(ws, s, "not_subscribed", `Subscribe to ${m.board} first`, { board: m.board });
        s.message(await this.boards.v2Transact(s, m));
        if (s.caps.includes("server-undo")) s.message(this.boards.v2History(s, m.board));
        return;
      case "undo":
      case "redo":
      case "history.skip":
        // Server undo is for sessions that were granted the cap; for anyone else it is ignored.
        if (!s.caps.includes("server-undo")) return;
        if (!this.boards.v2Subscribed(s, m.board))
          return this.end(ws, s, "not_subscribed", `Subscribe to ${m.board} first`, { board: m.board });
        s.message(
          await (m.type === "history.skip"
            ? this.boards.v2Undo(s, m.board, m.direction, m.guard)
            : this.boards.v2Undo(s, m.board, m.type)),
        );
        return;
      case "ping":
        s.message({ type: "pong", ...(m.t === undefined ? {} : { t: m.t }) });
        return;
      case "presence":
        if (!this.boards.v2Subscribed(s, m.board))
          return this.end(ws, s, "not_subscribed", "Subscribe before sending presence", { board: m.board });
        this.boards.v2Presence(s, m.board, { ...m, left: false });
        return;
      case "pong":
        return;
    }
  }
}
