// Every board this sidecar owns: its raw elements (the v1 board model agents and mods edit), the canonical elements
// derived from them (what the mods see), its undo history, and the mod sockets subscribed to it. REST or a WebSocket
// can load a board on first use. The SDK step is injected, so this is unit-tested without it.
//
// Derivation is incremental: after a raw change only the changed elements and their dependents go through ingest
// (src/core/ingest.ts), and the resulting ops commit as one transaction on the canonical store. There is no
// whole-scene conversion and no scene diff; a patch is exactly what the transaction changed.

import type { BoardInfo, Boards } from "../board/http.ts";
import { PaintCache } from "../board/paint-cache.ts";
import { cameraShot } from "../board/shot.ts";
import { Board, type BoardChange, BoardError as CameraError } from "../board/store.ts";
import { type ClientMessage, frame, isLocalBoardId, type ServerMessage, splitBoard } from "../canvas/protocol.ts";
import { type CanvasElement, isCanvasElement } from "../canvas/types.ts";
import { ingest, type PrepareFn } from "../core/ingest.ts";
import { openDatabase } from "../core/schema.ts";
import { SqliteStore } from "../core/store.ts";
import { applyTx, type Op } from "../core/tx.ts";
import { logger } from "../log/log.mjs";
import type { CanonicalElement } from "../protocol/index.ts";
import type { RawElement } from "./seeds.ts";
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
  /** False for clients that draw with their own renderer (web viewers): they get no `paints`. Default true. */
  readonly paints?: boolean;
}

/** The SDK step for a subset of raw elements: complete elements (generated labels included), any order. */
export type Convert = PrepareFn;

/** Adds presentation-only fields to an element on its way to a mod (e.g. Herdr's image cache key). */
export type Decorate = (el: CanvasElement) => CanvasElement;

type Log = (msg: string) => void;

const byIndex = (a: CanonicalElement, b: CanonicalElement) =>
  Number((a.index ?? "") > (b.index ?? "")) - Number((a.index ?? "") < (b.index ?? ""));

class Live {
  readonly store: Board;
  readonly viewers = new Set<Viewer>();
  readonly writer: Writer;
  /** The canonical elements (in memory until the persistent store is wired in). */
  readonly canon = new SqliteStore(openDatabase(":memory:"));
  /** Live canonical elements by id: what the mods see. */
  readonly prepared = new Map<string, CanonicalElement>();
  rev = 0;
  /** Raw elements, blocks and snapshots as of the last successful derivation, by identity. */
  private readonly seen = new Map<string, unknown>();
  private readonly seenBlocks = new Map<string, unknown>();
  private readonly seenSnapshots = new Map<string, unknown>();
  private converting: Promise<void> | null = null;
  private dirty = false;
  private hasScene: boolean;

  constructor(
    readonly id: string,
    private readonly convert: Convert,
    private readonly log: Log,
    storage?: { saver: BoardSaver; state: SavedBoard | undefined },
    private readonly decorate: Decorate = (el) => el,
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
      () => {
        persist();
        void this.reconvert();
      },
      storage?.state,
    );
    this.hasScene = this.store.elements.size === 0;
    // Snapshots restored from the saved board keep their own content; only new ones are taken from the store.
    for (const [name, snap] of this.store.snapshots) this.seenSnapshots.set(name, snap);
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

  /** A restored board must finish its first derivation before a subscriber sees a scene. */
  ready(): Promise<boolean> | undefined {
    if (this.hasScene) return;
    return (this.converting ?? this.reconvert()).then(() => this.hasScene);
  }

  async camera(body: Record<string, unknown>) {
    if (!this.viewers.size) throw new CameraError("Open the board in a viewer first", 409);
    await this.converting;
    const shot = cameraShot(body, this.prepared as unknown as ReadonlyMap<string, CanvasElement>);
    this.broadcast(shot);
    return { success: true, subscribers: this.viewers.size, shot };
  }

  broadcast(m: ServerMessage): void {
    const data = frame(this.id, m);
    for (const v of this.viewers) v.send(data);
  }

  /** Herdr paints, computed on demand and cached per element clock. */
  readonly paints = new PaintCache();

  /** Canonical elements as a mod draws them: drawable types only; with paints (arrow strokes cut at labels) if asked. */
  private forMods(elements: readonly CanonicalElement[], paint: boolean): CanvasElement[] {
    const drawn = elements.filter(isCanvasElement) as unknown as CanvasElement[];
    return drawn.map((e) => {
      if (!paint) return this.decorate(e);
      const labelId =
        (e.type === "arrow" || e.type === "line") &&
        (e as { boundElements?: { id: string; type: string }[] | null }).boundElements?.find((b) => b.type === "text")?.id;
      const label = labelId ? (this.prepared.get(labelId) as unknown as CanvasElement | undefined) : undefined;
      return this.decorate(this.paints.paint(e, label));
    });
  }

  /** Sends an element-carrying message, painting only if some subscriber wants paints. */
  private broadcastElements(make: (paint: boolean) => ServerMessage): void {
    const frames = new Map<boolean, string>();
    for (const v of this.viewers) {
      const paint = v.paints !== false;
      let data = frames.get(paint);
      if (data === undefined) {
        data = frame(this.id, make(paint));
        frames.set(paint, data);
      }
      v.send(data);
    }
  }

  /** What a newly subscribed mod needs: status, the whole scene, the history buttons. */
  hello(v: Viewer): void {
    const send = (m: ServerMessage) => v.send(frame(this.id, m));
    send({ type: "status", upstream: "connected" });
    const elements = this.forMods([...this.prepared.values()].sort(byIndex), v.paints !== false);
    send({ type: "scene", rev: this.rev, elements });
    send({ type: "history", canUndo: this.writer.canUndo, canRedo: this.writer.canRedo });
  }

  /** Derives the raw changes and broadcasts what changed. One derivation at a time; the latest state wins. */
  reconvert(): Promise<void> {
    this.dirty = true;
    // Finish the current turn's edit batch before taking the first derivation snapshot.
    this.converting ??= new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.loop())
      .finally(() => {
        this.converting = null;
      });
    return this.converting;
  }

  private commit(ops: Op[]): CanonicalElement[] {
    const tx = (list: Op[]) =>
      applyTx(this.canon, this.id, { id: crypto.randomUUID(), client: "v1", actor: { kind: "engine" }, ops: list }, {
        create: true,
      });
    const all = tx(ops);
    if (all.ok) {
      this.rev = all.rev;
      return [...all.elements];
    }
    // One bad element must not wedge the board: apply what is valid, log the rest.
    this.log(`${this.id} derivation rejected (${all.message}); applying op by op`);
    const changed = new Map<string, CanonicalElement>();
    for (const op of ops) {
      const one = tx([op]);
      if (!one.ok) {
        this.log(`${this.id} skipped ${op.op}: ${one.message}`);
        continue;
      }
      this.rev = one.rev;
      for (const e of one.elements) changed.set(e.id, e);
    }
    return [...changed.values()];
  }

  private async loop(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      const t0 = performance.now();
      const raw = new Map(this.store.elements);
      const changed = [...raw].flatMap(([id, el]) => (this.seen.get(id) === el ? [] : [id]));
      const removed = [...this.seen.keys()].filter((id) => !raw.has(id));
      const blocks = new Map(this.store.blocks);
      const putBlocks = [...blocks.values()].filter((b) => this.seenBlocks.get(b.id) !== b);
      const dropBlocks = [...this.seenBlocks.keys()].filter((id) => !blocks.has(id));
      const snapshots = new Map(this.store.snapshots);
      const saveSnapshots = [...snapshots].flatMap(([name, snap]) => (this.seenSnapshots.get(name) === snap ? [] : [name]));
      if (!changed.length && !removed.length && !putBlocks.length && !dropBlocks.length && !saveSnapshots.length) {
        this.hasScene = true;
        continue;
      }
      try {
        const { ops, prepared } =
          changed.length || removed.length
            ? await ingest(
                { changed, removed, raw: raw as ReadonlyMap<string, RawElement>, canonical: this.prepared },
                this.convert,
              )
            : { ops: [] as Op[], prepared: 0 };
        // A block's source and geometry commit together; snapshots see the state after this derivation.
        ops.push(
          ...putBlocks.map((block): Op => ({ op: "block.put", block })),
          ...dropBlocks.map((id): Op => ({ op: "block.delete", id })),
          ...saveSnapshots.map((name): Op => ({ op: "snapshot.save", name })),
        );
        const elements = ops.length ? this.commit(ops) : [];
        for (const id of changed) this.seen.set(id, raw.get(id));
        for (const id of removed) this.seen.delete(id);
        for (const b of putBlocks) this.seenBlocks.set(b.id, b);
        for (const id of dropBlocks) this.seenBlocks.delete(id);
        for (const name of saveSnapshots) this.seenSnapshots.set(name, snapshots.get(name));
        this.hasScene = true;
        for (const e of elements) {
          if (e.isDeleted) this.prepared.delete(e.id);
          else this.prepared.set(e.id, e);
        }
        if (!elements.length) continue;
        const live = elements.filter((e) => !e.isDeleted && isCanvasElement(e));
        const remove = elements.filter((e) => e.isDeleted || !isCanvasElement(e)).map((e) => e.id);
        for (const id of remove) this.paints.forget(id);
        live.sort(byIndex);
        this.broadcastElements((paint) => ({ type: "patch", rev: this.rev, upsert: this.forMods(live, paint), remove }));
        const ms = (performance.now() - t0).toFixed(1);
        this.log(
          `${this.id} rev ${this.rev}: ${live.length} up, ${remove.length} removed, ${prepared} prepared (${ms} ms)`,
        );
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
    private readonly decorate?: Decorate,
  ) {}

  get(id: string): Live {
    let b = this.live.get(id);
    if (!b) {
      if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
      const state = this.saver?.load(id);
      b = new Live(id, this.convert, this.log, this.saver ? { saver: this.saver, state } : undefined, this.decorate);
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
