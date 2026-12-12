// Every board this sidecar owns: its elements (the board store), the converted scene the mods see, its undo
// history, and the mod sockets subscribed to it. REST or a WebSocket can load a board on first use.
// The SDK conversion is injected, so this is unit-tested without it.

import type { BoardInfo, Boards } from "../board/http.ts";
import { cameraShot } from "../board/shot.ts";
import { Board, type BoardChange, BoardError as CameraError } from "../board/store.ts";
import { type ClientMessage, frame, isLocalBoardId, type ServerMessage, splitBoard } from "../canvas/protocol.ts";
import type { CanvasElement } from "../canvas/types.ts";
import { logger } from "../log/log.mjs";
import { diff, type RawElement } from "./diff.ts";
import type { BoardSaver, SavedBoard } from "./save.ts";
import { Writer } from "./writer.ts";

const debug = logger("sidecar").debug;

/** Boards on other machines (src/sidecar/relay.ts). */
export interface Remote {
  subscribe(v: Viewer, id: string): void;
  unsubscribe(v: Viewer, id?: string): void;
  send(id: string, msg: Exclude<ClientMessage, { type: "preview" | "subscribe" | "unsubscribe" }>): void;
}

/** A mod socket (or a relay's); it receives board frames as JSON text. */
export interface Viewer {
  send(data: string): void;
}

/** Raw board elements -> what the mod draws. */
export type Convert = (raw: readonly RawElement[]) => Promise<CanvasElement[]>;

type Log = (msg: string) => void;

class Live {
  readonly store: Board;
  readonly viewers = new Set<Viewer>();
  readonly writer: Writer;
  prepared = new Map<string, CanvasElement>();
  rev = 0;
  private converting: Promise<void> | null = null;
  private dirty = false;
  private hasScene: boolean;

  constructor(
    readonly id: string,
    private readonly convert: Convert,
    private readonly log: Log,
    storage?: { saver: BoardSaver; state: SavedBoard | undefined },
  ) {
    const saver = storage?.saver;
    const extras = storage?.state?.extras ?? {};
    const persist = () =>
      saver?.schedule(id, () => ({
        elements: this.store.list(),
        blocks: [...this.store.blocks.values()],
        snapshots: [...this.store.snapshots.values()],
        extras,
      }));
    this.store = new Board(
      () => {
        persist();
        void this.reconvert();
      },
      persist,
      storage?.state,
    );
    this.hasScene = this.store.elements.size === 0;
    const s = this.store;
    this.writer = new Writer(
      {
        create: async (el) => s.create(el, true),
        update: async (id, fields, editorRoutes) => s.update(id, fields, editorRoutes),
        remove: async (id) => s.remove(id),
      },
      {
        raw: () => s.elements as Map<string, RawElement>,
        prepared: (id) => this.prepared.get(id) as Readonly<Record<string, unknown>> | undefined,
      },
      (canUndo, canRedo) => this.broadcast({ type: "history", canUndo, canRedo }),
    );
  }

  /** A restored board must finish its first conversion before a subscriber sees a scene. */
  ready(): Promise<boolean> | undefined {
    if (this.hasScene) return;
    return (this.converting ?? this.reconvert()).then(() => this.hasScene);
  }

  async camera(body: Record<string, unknown>) {
    if (!this.viewers.size) throw new CameraError("Open the board in a viewer first", 409);
    await this.converting;
    const shot = cameraShot(body, this.prepared);
    this.broadcast(shot);
    return { success: true, subscribers: this.viewers.size, shot };
  }

  broadcast(m: ServerMessage): void {
    const data = frame(this.id, m);
    for (const v of this.viewers) v.send(data);
  }

  /** What a newly subscribed mod needs: status, the whole scene, the history buttons. */
  hello(v: Viewer): void {
    const send = (m: ServerMessage) => v.send(frame(this.id, m));
    send({ type: "status", upstream: "connected" });
    send({ type: "scene", rev: this.rev, elements: [...this.prepared.values()] });
    send({ type: "history", canUndo: this.writer.canUndo, canRedo: this.writer.canRedo });
  }

  /** Converts raw -> prepared and broadcasts the difference. One conversion at a time; the latest state wins. */
  reconvert(): Promise<void> {
    this.dirty = true;
    // Finish the current turn's edit batch before taking the first conversion snapshot.
    this.converting ??= new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.loop())
      .finally(() => {
        this.converting = null;
      });
    return this.converting;
  }

  private async loop(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      const t0 = performance.now();
      try {
        const next = await this.convert([...this.store.elements.values()]);
        this.hasScene = true;
        const patch = diff(this.prepared, next);
        this.prepared = new Map(next.map((e) => [e.id, e]));
        if (!patch.upsert.length && !patch.remove.length) continue;
        this.rev++;
        this.broadcast({ type: "patch", rev: this.rev, upsert: patch.upsert, remove: patch.remove });
        const ms = (performance.now() - t0).toFixed(1);
        this.log(`${this.id} rev ${this.rev}: ${patch.upsert.length} up, ${patch.remove.length} removed (${ms} ms)`);
      } catch (e) {
        this.log(`${this.id} conversion failed: ${String(e)}`);
      }
    }
  }
}

export class Registry implements Boards {
  private readonly live = new Map<string, Live>();
  private readonly subscribed = new Map<Viewer, Set<Live>>();

  constructor(
    private readonly convert: Convert,
    private readonly log: Log = () => {},
    private readonly relay?: Remote,
    private readonly saver?: BoardSaver,
  ) {}

  get(id: string): Live {
    let b = this.live.get(id);
    if (!b) {
      if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
      const state = this.saver?.load(id);
      b = new Live(id, this.convert, this.log, this.saver ? { saver: this.saver, state } : undefined);
      this.live.set(id, b);
      this.log(`board ${id} ${state ? "restored" : "created"}`);
    }
    return b;
  }

  camera(id: string, body: Record<string, unknown>) {
    return this.get(id).camera(body);
  }

  board(id: string): Board {
    return this.get(id).store;
  }

  change(id: string, job: () => Promise<BoardChange | undefined>): Promise<void> {
    return this.get(id).writer.applyChange(job);
  }

  reset<T>(id: string, job: () => T): Promise<T> {
    return this.get(id).writer.reset(job);
  }

  info(id: string): BoardInfo {
    const b = this.get(id);
    return { id, elements: b.store.elements.size, viewers: b.viewers.size };
  }

  list(): BoardInfo[] {
    const live = new Set(this.live.keys());
    const active = [...live].map((id) => this.info(id));
    return active.concat(this.saver?.list(live) ?? []);
  }

  /** Sends a socket the board's full state, then its changes. A socket may follow several boards (a relay does). */
  async subscribe(v: Viewer, id: string): Promise<void> {
    const { machine } = splitBoard(id);
    const remote = this.relay ? " (remote, via relay)" : " (remote, no relay)";
    debug(`board ${id}: subscribe${machine === null ? "" : remote}`);
    if (machine !== null) {
      if (this.relay) {
        this.relay.subscribe(v, id);
        return;
      }
      const m: ServerMessage = { type: "status", upstream: "disconnected", detail: `no relay to ${machine}` };
      v.send(frame(id, m));
      return;
    }
    let b: Live;
    try {
      b = this.get(id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      v.send(frame<ServerMessage>(id, { type: "status", upstream: "disconnected", detail }));
      return;
    }
    this.subscribed.set(v, (this.subscribed.get(v) ?? new Set()).add(b));
    const ready = b.ready();
    if (ready) {
      const converted = await ready;
      if (!this.subscribed.get(v)?.has(b) || b.viewers.has(v)) return;
      if (!converted) {
        this.unsubscribe(v, id);
        v.send(
          frame<ServerMessage>(id, {
            type: "status",
            upstream: "disconnected",
            detail: "Saved scene could not be prepared",
          }),
        );
        return;
      }
    }
    b.viewers.add(v);
    b.hello(v);
  }

  /** Stops one board's frames to the socket, or all of them (the socket closed). */
  unsubscribe(v: Viewer, id?: string): void {
    debug(`board ${id ?? "*"}: unsubscribe`);
    if (id === undefined || splitBoard(id).machine !== null) this.relay?.unsubscribe(v, id);
    for (const b of this.subscribed.get(v) ?? []) {
      if (id !== undefined && b.id !== id) continue;
      b.viewers.delete(v);
      this.subscribed.get(v)?.delete(b);
    }
    if (!this.subscribed.get(v)?.size) this.subscribed.delete(v);
  }

  /** Edits from a mod. `preview` is answered by the caller (it needs the paint generator). */
  async onClient(v: Viewer, board: string, m: Exclude<ClientMessage, { type: "preview" }>): Promise<void> {
    if (m.type === "subscribe") return this.subscribe(v, board);
    if (m.type === "unsubscribe") return Promise.resolve(this.unsubscribe(v, board));
    if (splitBoard(board).machine !== null) return Promise.resolve(this.relay?.send(board, m));
    const { writer } = this.get(board);
    if (m.type === "ops") return writer.apply(m.ops, m.history !== "local");
    return m.type === "undo" ? writer.undo() : writer.redo();
  }
}
