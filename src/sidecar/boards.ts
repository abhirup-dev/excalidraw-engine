import type { Comments, DiscussionChange } from "../core/comments.ts";
import { byIndex } from "../protocol/order.ts";
import { Metrics } from "./metrics.ts";
// The v1 adapter: every board this sidecar owns, served over the v1 WebSocket and REST surface from the canonical
// store (src/core). Each live board keeps a raw model (the v1 board model agents and mods edit, src/board/store.ts),
// the canonical elements derived from it (what the mods see), its undo history, and the mod sockets subscribed to it.
// REST or a WebSocket loads a board on first use. The SDK step is injected, so this is unit-tested without it.
//
// Writes go through one queue per board (Live.run): a v1 write edits the raw model, derives the change (only the
// changed elements and their dependents go through ingest, src/core/ingest.ts) and commits it to the canonical store
// as the writer's client and actor before its caller hears back; a v2 transaction commits in the same queue, so
// nothing commits while a v1 change is converting. A commit is all or nothing (chunked at MAX_OPS inside one SQLite
// transaction); a rejected one puts the raw model back and the caller gets the error. The raw model is editable only
// inside a write; after a commit it holds the write's raw elements (which derive to what was committed) and the
// store's state for everything else a commit changed (v2 transactions included). A patch is exactly what the
// transaction changed.
//
// Persistence is the store: a board it holds loads from its canonical elements, blocks and snapshots (the raw model
// starts as those complete elements; shorthand is gone once ingested), with its revision. A board only the legacy
// boards folder has (src/sidecar/save.ts; that file is never written) is imported on first open by importSavedBoard
// (src/legacy/convert.ts, the same atomic import as `excalidraw import`) and then loads from the store. Images live in the blob store: commits detach them, the v1 wire gets them inline again.

import type { BoardInfo, Boards } from "../board/http.ts";
import { PaintCache } from "../board/paint-cache.ts";
import { rawView, viewDependents } from "../board/shorthand.ts";
import { cameraShot } from "../board/shot.ts";
import {
  Board,
  type BoardChange,
  type BoardElement,
  BoardError,
  type BoardState,
  type Snapshot,
} from "../board/store.ts";
import { type ClientMessage, frame, isLocalBoardId, type ServerMessage, splitBoard } from "../canvas/protocol.ts";
import { type CanvasElement, isCanvasElement } from "../canvas/types.ts";
import type { BlobStore } from "../core/blobs.ts";
import { resumable } from "../core/gc.ts";
import { ingest, type PrepareFn } from "../core/ingest.ts";
import { attachMedia, detachMedia, filesOf, inlineImageIds } from "../core/media.ts";
import { openDatabase } from "../core/schema.ts";
import { type BoardRow, type SnapshotRow, SqliteStore, type Store } from "../core/store.ts";
import { type Ack, applyChunked, applyTx, type Op, type TxOptions, type TxOutcome } from "../core/tx.ts";
import { importSavedBoard } from "../legacy/convert.ts";
import { logger } from "../log/log.mjs";
import {
  type Author,
  type CanonicalElement,
  type ClientInfo,
  type ClientMessage as ClientMessageV2,
  type DiagramBlock,
  type FileInfo,
  MAX_MESSAGE_BYTES,
  MAX_OPS,
  type NackCode as NackCodeV2,
  RETRYABLE_NACKS,
  type ServerMessage as ServerMessageV2,
  type Since,
  SNAPSHOT_PART_ELEMENTS,
  tooManyOps,
} from "../protocol/index.ts";
import type { BoardSaver, SavedBoard } from "./save.ts";
import { type Rejection, writeRejected } from "./save.ts";
import type { RawElement } from "./seeds.ts";
import { BoardUndo } from "./undo.ts";
import { ENGINE, Writer } from "./writer.ts";

const debug = logger("sidecar").debug;

/** Boards on other machines (src/sidecar/relay.ts). */
export interface Remote {
  subscribe(v: Viewer, id: string): void;
  unsubscribe(v: Viewer, id?: string): void;
  send(id: string, msg: Exclude<ClientMessage, { type: "preview" | "subscribe" | "unsubscribe" }>): void;
}

/** A mod socket (or a relay's); it receives board frames as JSON text. */
export interface Viewer {
  close?(code: number, reason: string): void;
  send(data: string): void;
  /** Who its edits are committed as (default: an anonymous mod). */
  readonly author?: Author;
  /** False for clients that draw with their own renderer (web viewers): they get no `paints`. Default true. */
  readonly paints?: boolean;
}

/** A v2 session subscribed to a board: it receives protocol v2 frames (JSON text). */
export interface V2Sub {
  readonly acked?: Map<string, number>;
  readonly closed?: boolean;
  close?(code: number, reason: string): void;
  readonly id?: string;
  readonly client: ClientInfo;
  readonly actor: { readonly kind: string; readonly name?: string };
  /** Caps granted in `welcome`; `server-undo` makes its transactions undoable (src/sidecar/undo.ts). */
  readonly caps?: readonly string[];
  send(data: string): void;
  sendSnapshot?(frames: IterableIterator<string>): Promise<void>;
}

const serverUndo = (sub: V2Sub) => sub.caps?.includes("server-undo") ?? false;

type SnapshotFrame = Extract<ServerMessageV2, { type: "snapshot" }>;
const frameFits = (wire: string) => Buffer.byteLength(wire) <= MAX_MESSAGE_BYTES;
const sizeMessage = `Change exceeds the v2 message limit of ${MAX_MESSAGE_BYTES} bytes`;

const ackMessage = (ack: Ack, duplicate = ack.duplicate): Extract<ServerMessageV2, { type: "ack" }> => ({
  type: "ack",
  board: ack.board,
  id: ack.tx,
  rev: ack.rev,
  results: ack.results,
  elements: ack.elements,
  blocks: ack.blocks ?? [],
  ...(duplicate ? { duplicate: true } : {}),
});

const MOD: Author = { client: "v1-mod", actor: { kind: "human" } };

/** The SDK step for a subset of raw elements: complete elements (generated labels included), any order. */
export type Convert = PrepareFn;

/** Adds presentation-only fields to an element on its way to a mod (e.g. Herdr's image cache key). */
export type Decorate = (el: CanvasElement) => CanvasElement;

type Log = (msg: string) => void;

/** Where boards persist: the canonical store, optionally its blob store (images) and the export mirror. */
export interface Core {
  readonly comments?: Comments;
  readonly storeDir?: string;
  readonly event?: (fields: Record<string, unknown>) => void;
  readonly store: Store;
  readonly blobs?: BlobStore | undefined;
  readonly mirror?: { changed(board: string): void } | undefined;
}

/** A stored snapshot as the raw model keeps it. */
const rawSnapshot = (s: SnapshotRow, inline: (e: CanonicalElement) => BoardElement): Snapshot => ({
  name: s.name,
  createdAt: new Date(s.createdAt).toISOString(),
  elements: s.elements.map(inline),
  ...(s.blocks.length ? { blocks: s.blocks } : {}),
});

/** One ack for transactions applied one after the other: the last one's revision and history, all they changed. */
const covering = (tx: string, acks: readonly Ack[]): Ack => {
  const last = acks.at(-1)!;
  const elements = new Map<string, CanonicalElement>();
  const blocks = new Map<string, { id: string; block: DiagramBlock | null }>();
  for (const ack of acks) {
    for (const e of ack.elements) elements.set(e.id, e);
    for (const b of ack.blocks ?? []) blocks.set(b.id, b);
  }
  return {
    ok: true,
    board: last.board,
    epoch: last.epoch,
    rev: last.rev,
    tx,
    client: last.client,
    actor: last.actor,
    results: acks.flatMap((ack) => ack.results),
    elements: [...elements.values()],
    ...(blocks.size ? { blocks: [...blocks.values()] } : {}),
    ...(acks.every((ack) => ack.noop) ? { noop: true } : {}),
  };
};

class Live {
  lastUsed = Date.now();
  private jobs = 0;
  get busy() {
    return !!(this.jobs || this.viewers.size || this.reviewers.size || this.v2.size || this.importError);
  }
  importError: string | undefined;
  readonly store: Board;
  readonly reviewers = new Set<{ close(code: number, reason: string): void; send(data: string): unknown }>();
  readonly viewers = new Set<Viewer>();
  readonly writer: Writer;
  /** Live canonical elements by id: what the mods see. */
  readonly prepared = new Map<string, CanonicalElement>();
  rev = 0;
  /** Raw elements, blocks and snapshots as of the last successful derivation, by identity. */
  private readonly seen = new Map<string, unknown>();
  private readonly seenBlocks = new Map<string, unknown>();
  private readonly seenSnapshots = new Map<string, unknown>();
  /** Every change of this board runs here, one at a time: v1 writes (change, derive, commit), v2 transactions. */
  private queue: Promise<unknown> = Promise.resolve();
  /** True while a v1 write's job runs: the only time the raw model may change. */
  private writing = false;
  private hasScene: boolean;
  /** The canonical store this board commits to. */
  readonly canon: Store;
  private readonly blobs: BlobStore | undefined;

  constructor(
    readonly id: string,
    private readonly convert: Convert,
    private readonly log: Log,
    private readonly core: Core,
    private readonly metrics: Metrics,
    /** The legacy file of a board the store does not have yet, until importLegacy brings it in. */
    private legacy: SavedBoard | undefined,
    private readonly decorate: Decorate = (el) => el,
  ) {
    this.canon = core.store;
    this.blobs = core.blobs;
    this.undo = new BoardUndo(this.canon, id);
    const row = this.canon.board(id);
    if (row) this.core.comments?.migrate(id);
    this.store = new Board(
      () => {},
      () => {},
      row ? this.stored() : undefined,
      () => this.writing,
    );
    // What the store already holds needs no derivation.
    if (row) {
      this.markSeen();
      this.legacy = undefined;
    }
    this.hasScene = !this.legacy;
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
      (job, who) => this.write(() => job(), who),
    );
  }

  /** A canonical element (or its raw view) as the v1 wire and the raw model carry it: images inline. */
  private inline(e: CanonicalElement | BoardElement, snapshot?: string): BoardElement {
    return { ...(this.blobs ? attachMedia(e, this.blobs, this.id, snapshot) : e) } as unknown as BoardElement;
  }

  /** A canonical element by id, as the raw view reads it. */
  private readonly canonical = (id: string) => this.prepared.get(id) as unknown as BoardElement | undefined;

  /**
   * Shows `ids`, and the elements whose raw view depends on them, in the raw model as the store holds them (see
   * src/board/shorthand.ts: generated labels folded into their container's `label`), and marks them derived.
   */
  private project(ids: Iterable<string>): void {
    const all = new Set<string>();
    const lookup = (id: string) => this.canonical(id) ?? this.store.elements.get(id);
    for (const id of ids) {
      all.add(id);
      for (const dep of viewDependents(id, lookup)) all.add(dep);
    }
    const kept: BoardElement[] = [];
    const gone: string[] = [];
    for (const id of all) {
      const e = this.canonical(id);
      const view = e && rawView(e, this.canonical);
      if (view) kept.push(this.inline(view));
      else if (this.store.elements.has(id)) gone.push(id);
    }
    this.store.adopt(kept, gone);
    for (const id of all) {
      const el = this.store.elements.get(id);
      if (el) this.seen.set(id, el);
      else this.seen.delete(id);
    }
  }

  /**
   * The board as the store holds it, as the raw model carries it; also sets the canonical map and revision. An image
   * whose file cannot be read stays without it rather than failing.
   */
  private stored(): BoardState {
    const row = this.canon.board(this.id);
    if (row) this.rev = row.rev;
    this.prepared.clear();
    for (const { element } of this.canon.elements(this.id)) this.prepared.set(element.id, element);
    const inline = (e: CanonicalElement | BoardElement): BoardElement => {
      try {
        return this.inline(e);
      } catch {
        return { ...e } as unknown as BoardElement;
      }
    };
    const elements = [...this.prepared.values()].flatMap((e) => {
      const view = rawView(e as unknown as BoardElement, this.canonical);
      return view ? [inline(view)] : [];
    });
    return {
      elements,
      blocks: this.canon.blocks(this.id),
      snapshots: this.canon.snapshotList(this.id).map(({ name, createdAt, elementCount }) => {
        let scene: Snapshot | undefined;
        const read = () => (scene ??= rawSnapshot(this.canon.snapshot(this.id, name)!, (e) => this.inline(e, name)));
        return {
          name,
          createdAt: new Date(createdAt).toISOString(),
          elementCount,
          get elements() {
            return read().elements;
          },
          get blocks() {
            return read().blocks ?? [];
          },
        };
      }),
    };
  }

  /** Marks everything the raw model holds as derived. */
  private markSeen(): void {
    this.seen.clear();
    this.seenBlocks.clear();
    this.seenSnapshots.clear();
    for (const [key, el] of this.store.elements) this.seen.set(key, el);
    for (const [key, block] of this.store.blocks) this.seenBlocks.set(key, block);
    for (const [name, snap] of this.store.snapshots) this.seenSnapshots.set(name, snap);
  }

  /**
   * Runs the steps after a commit (publishing it, showing it in the raw model). The commit stands whatever happens:
   * if a step throws, the raw model, its marks and the canonical map are rebuilt from the store and a warning is
   * logged, so the next derivation cannot see stale raw values as edits and revert the commit. False when it threw.
   */
  private afterCommit(steps: () => void): boolean {
    try {
      steps();
      return true;
    } catch (e) {
      this.log(`${this.id} warning: a step after commit failed (${String(e)}); rebuilt the board model from the store`);
      const state = this.stored();
      this.store.restore({
        elements: new Map(state.elements.map((e) => [e.id, e])),
        blocks: new Map(state.blocks.map((b) => [b.id, b])),
        snapshots: new Map(state.snapshots.map((snap) => [snap.name, snap])),
      });
      this.markSeen();
      return false;
    }
  }

  /** Resolves when no write or transaction is running or queued. */
  async settled(): Promise<void> {
    let q: Promise<unknown>;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue);
  }

  /** A legacy board must finish its first derivation before a subscriber sees a scene. */
  ready(): Promise<boolean> | undefined {
    if (this.hasScene) return;
    return this.run(() => this.importLegacy()).then(() => this.hasScene);
  }

  /** Runs `job` after every change queued before it (one at a time per board). */
  private started = 0;
  run<T>(job: () => T | Promise<T>): Promise<T> {
    this.jobs++;
    const next = this.queue.then(() => {
      this.started = performance.now();
      if (this.canon.board(this.id)?.archived) throw new BoardError("Board archived", 404);
      return job();
    });
    this.queue = next
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.jobs--;
        this.lastUsed = Date.now();
      });
    return next;
  }

  /**
   * One v1 change: `job` edits the raw model, the change is derived and committed as `who`, then the raw model shows
   * what the store holds. Resolves with the job's result once committed. If the job, conversion or the commit fails,
   * nothing is committed, the raw model is put back and the error is thrown; once the commit is in, nothing is put
   * back (see `afterCommit`).
   */
  write<T>(job: (b: Board) => T | Promise<T>, who: Author): Promise<T> {
    return this.run(async () => {
      if (!this.hasScene) await this.importLegacy();
      if (!this.hasScene)
        throw new BoardError(`Board ${this.id}: its saved file could not be imported (see the engine log)`, 409);
      const saved = this.store.save();
      this.writing = true;
      try {
        const result = await job(this.store);
        this.writing = false;
        await this.derive(who);
        return result;
      } catch (e) {
        this.store.restore(saved);
        throw e;
      } finally {
        this.writing = false;
      }
    });
  }

  /**
   * A board only the legacy folder has: imported whole (elements, blocks, snapshots) by importSavedBoard, atomically,
   * then loaded from the store like any stored board. A failed import commits nothing. Keep the raw model read-only
   * until the daemon restarts after repair.
   */
  private async importLegacy(): Promise<void> {
    const legacy = this.legacy;
    if (this.hasScene || !legacy || this.importError) return;
    try {
      const out = await importSavedBoard({ store: this.canon, blobs: this.blobs }, this.id, legacy, this.convert, {
        report: (items) => {
          if (this.core.storeDir) writeRejected(this.core.storeDir, this.id, items);
        },
      });
      const dropped = out.dropped.length ? `; images without data: ${out.dropped.join(", ")}` : "";
      this.log(`${this.id} imported from the legacy boards folder: ${out.elements} elements, rev ${out.rev}${dropped}`);
    } catch (e) {
      this.importError = String(e);
      this.store.load(legacy);
      this.log(`${this.id} legacy import failed, nothing committed: ${String(e)}`);
      return;
    }
    this.legacy = undefined;
    this.core.comments?.migrate(this.id);
    this.store.load(this.stored());
    this.markSeen();
    this.hasScene = true;
    this.core.mirror?.changed(this.id);
  }

  async camera(body: Record<string, unknown>) {
    const subscribers = this.viewers.size + this.v2.size;
    if (!subscribers) throw new BoardError("Open the board in a viewer first", 409);
    await this.settled();
    const shot = cameraShot(body, this.prepared as unknown as ReadonlyMap<string, CanvasElement>);
    this.broadcast(shot);
    for (const sub of this.v2) sub.send(JSON.stringify({ ...shot, board: this.id }));
    return { success: true, subscribers, shot };
  }

  broadcast(m: ServerMessage): void {
    const data = frame(this.id, m);
    for (const v of this.viewers) this.deliver(v, () => data);
  }

  /** Herdr paints, computed on demand and cached per element clock. */
  readonly paints = new PaintCache();

  /** Canonical elements as a mod draws them: drawable types only; with paints (arrow strokes cut at labels) if asked. */
  private forMods(elements: readonly CanonicalElement[], paint: boolean): CanvasElement[] {
    const drawn = elements.filter(isCanvasElement) as unknown as CanvasElement[];
    const wire = (e: CanvasElement) => this.decorate(this.blobs ? attachMedia(e, this.blobs, this.id) : e);
    return drawn.map((e) => {
      if (!paint) return wire(e);
      const labelId =
        (e.type === "arrow" || e.type === "line") &&
        (e as { boundElements?: { id: string; type: string }[] | null }).boundElements?.find((b) => b.type === "text")
          ?.id;
      const label = labelId ? (this.prepared.get(labelId) as unknown as CanvasElement | undefined) : undefined;
      return wire(this.paints.paint(e, label));
    });
  }

  /** A missed revision requires a fresh subscription. A failed socket must not
   * prevent the other sockets or the export mirror from receiving this commit. */
  private deliver(peer: Viewer | V2Sub, frame: () => string): void {
    try {
      peer.send(frame());
    } catch (error) {
      this.log(`${this.id} warning: delivery failed at revision ${this.rev}: ${String(error)}`);
      try {
        peer.close?.(4010, "Resubscribe after missed revision");
      } catch (closeError) {
        this.log(`${this.id} warning: disconnect failed: ${String(closeError)}`);
      }
    }
  }

  /** Sends an element-carrying message, painting only if some subscriber wants paints. */
  private broadcastElements(make: (paint: boolean) => ServerMessage): void {
    const frames = new Map<boolean, string>();
    for (const v of this.viewers)
      this.deliver(v, () => {
        const paint = v.paints !== false;
        let data = frames.get(paint);
        if (data === undefined) {
          data = frame(this.id, make(paint));
          frames.set(paint, data);
        }
        return data;
      });
  }

  /** What a newly subscribed mod needs: status, the whole scene, the history buttons. */
  hello(v: Viewer): void {
    const send = (m: ServerMessage) => v.send(frame(this.id, m));
    send({ type: "status", upstream: "connected" });
    const elements = this.forMods([...this.prepared.values()].sort(byIndex), v.paints !== false);
    send({ type: "scene", rev: this.rev, elements });
    send({ type: "history", canUndo: this.writer.canUndo, canRedo: this.writer.canRedo });
  }

  /** Image data leaves the elements for the blob store. A bad image is logged and kept inline. */
  private detach(op: Op): Op {
    const blobs = this.blobs;
    if (!blobs) return op;
    try {
      if (op.op === "create") return { ...op, element: detachMedia(op.element, blobs, this.id) };
      if (op.op === "set" && op.fields.customData !== undefined) {
        const merged = { ...this.prepared.get(op.id), ...op.fields };
        const { customData } = detachMedia(merged, blobs, this.id) as { customData?: unknown };
        const { customData: _inline, ...fields } = op.fields;
        return { ...op, fields: customData === undefined ? fields : { ...fields, customData } };
      }
    } catch (e) {
      this.log(`${this.id} image kept inline: ${String(e)}`);
    }
    return op;
  }

  /**
   * Commits derived ops as `who`, all or nothing. Each chunk fits MAX_OPS and the v2 message size limit.
   * A refused chunk rolls back the SQLite transaction, including all preceding chunks.
   */
  private commit(input: Op[], who: Author): Ack[] {
    // Blob references need the board row, so it exists before images are detached (all in one SQLite transaction).
    return this.canon.atomic(() => {
      if (this.blobs && !this.canon.board(this.id)) this.canon.createBoard(this.id, { now: Date.now() });
      const ops = input.map((op) => this.detach(op));
      const tx = { id: crypto.randomUUID(), client: who.client, actor: who.actor };
      const { acks, nack } = applyChunked(this.canon, this.id, tx, ops, {
        create: true,
        sizeProblem: (ack) => this.writeSizeProblem(ack),
      });
      if (nack)
        throw new BoardError(`Change not committed: ${nack.message}`, nack.code === "precondition_failed" ? 409 : 400);
      return acks;
    });
  }

  /**
   * Publishes one committed transaction, in revision order: the canonical map, a v1 patch for mods and viewers, a
   * v2 delta for every v2 subscriber except `origin` (which gets the ack), the export mirror.
   */
  private committed(ack: Ack, origin?: V2Sub, hasFiles = false): void {
    if (ack.noop) return;
    this.rev = ack.rev;
    const duration = performance.now() - this.started;
    this.metrics.commits++;
    this.metrics.commitMs += duration;
    this.core.event?.({
      event: "commit",
      board: this.id,
      client: ack.client,
      session: origin?.id ?? null,
      tx: ack.tx,
      rev: ack.rev,
      duration,
      bytes: Buffer.byteLength(JSON.stringify(ack)),
    });
    this.undo.observe(ack);
    const elements = ack.elements;
    for (const e of elements) {
      if (e.isDeleted) this.prepared.delete(e.id);
      else this.prepared.set(e.id, e);
    }
    const live = elements.filter((e) => !e.isDeleted && isCanvasElement(e));
    // v1 has no file-delta channel. Send fresh inline bytes for every live
    // reference without changing its element clock or the canonical v2 delta.
    if ((hasFiles || this.viewers.size) && this.blobs) {
      const changed = new Set(this.blobs.files(this.id, ack.rev - 1).map((f) => f.fileId));
      if (changed.size) {
        const included = new Set(live.map((e) => e.id));
        const refresh: string[] = [];
        for (const e of this.prepared.values()) {
          if (e.type !== "image" || typeof e.fileId !== "string" || !changed.has(e.fileId) || included.has(e.id))
            continue;
          live.push(e);
          refresh.push(e.id);
        }
        // Unchanged references have no element delta to refresh their inline bytes.
        if (refresh.length) this.project(refresh);
      }
    }
    const remove = elements.filter((e) => e.isDeleted || !isCanvasElement(e)).map((e) => e.id);
    for (const id of remove) this.paints.forget(id);
    live.sort(byIndex);
    // Even a metadata-only commit advances the revision expected by v1 clients.
    this.broadcastElements((paint) => ({ type: "patch", rev: this.rev, upsert: this.forMods(live, paint), remove }));
    if (this.v2.size) {
      let data: string | undefined;
      const encode = () => {
        if (data !== undefined) return data;
        data = this.encodeDelta(ack);
        return data;
      };
      for (const sub of this.v2)
        if (sub !== origin)
          this.deliver(sub, () => {
            const wire = encode();
            this.metrics.deltaBytes += Buffer.byteLength(wire);
            return wire;
          });
    }
    this.core.mirror?.changed(this.id);
  }

  private encodeDelta(ack: Ack): string {
    const from = ack.rev - 1;
    const delta: ServerMessageV2 = {
      type: "delta",
      board: this.id,
      rev: ack.rev,
      from,
      tx: { id: ack.tx, client: ack.client, actor: ack.actor },
      elements: ack.elements,
      blocks: ack.blocks ?? [],
      files: this.filesFor(ack.elements, from),
      comments: this.core.comments?.since(this.id, from) ?? [],
    };
    return JSON.stringify(delta);
  }

  private emptySnapshot(row: Pick<BoardRow, "epoch" | "rev">): SnapshotFrame {
    return {
      type: "snapshot",
      board: this.id,
      epoch: row.epoch,
      rev: row.rev,
      // Reserve enough digits for all valid part counts, including a metadata-only first part.
      part: Number.MAX_SAFE_INTEGER,
      parts: Number.MAX_SAFE_INTEGER,
      elements: [],
      blocks: [],
      files: {},
      comments: [],
    };
  }

  private snapshotMetadata(base: SnapshotFrame): SnapshotFrame {
    return {
      ...base,
      blocks: this.canon.blocks(this.id),
      files: this.filesFor(),
      comments: this.core.comments?.read(this.id).threads ?? [],
    };
  }

  private writeSizeProblem(ack: Ack, socketAck = false, stagedFiles = false): string | undefined {
    if (socketAck && !frameFits(JSON.stringify(ackMessage(ack, true)))) return sizeMessage;
    if (ack.noop) return;
    const deltaBytes = Buffer.byteLength(this.encodeDelta(ack));
    if (deltaBytes > MAX_MESSAGE_BYTES) return sizeMessage;
    const bare = this.emptySnapshot({ epoch: ack.epoch, rev: Number.MAX_SAFE_INTEGER });
    if ((stagedFiles || ack.blocks?.length) && !frameFits(JSON.stringify(this.snapshotMetadata(bare))))
      return `${sizeMessage} (snapshot metadata)`;
    // A later snapshot must be able to carry each live element on its own.
    const elementBudget = MAX_MESSAGE_BYTES - Buffer.byteLength(JSON.stringify(bare));
    if (
      deltaBytes > elementBudget &&
      ack.elements.some((e) => !e.isDeleted && Buffer.byteLength(JSON.stringify(e)) > elementBudget)
    )
      return `${sizeMessage} (snapshot element)`;
  }

  /**
   * File infos for the image elements in `elements` plus every file re-pointed after revision `since` (all of the
   * board's files when `elements` is omitted).
   */
  private filesFor(elements?: readonly CanonicalElement[], since?: number): Record<string, FileInfo> {
    const out: Record<string, FileInfo> = {};
    const blobs = this.blobs;
    if (!blobs) return out;
    if (!elements || since !== undefined)
      for (const f of blobs.files(this.id, since)) out[f.fileId] = { hash: f.hash, mime: f.mime, size: f.size };
    if (!elements) return out;
    for (const e of elements) {
      const fileId = (e as { fileId?: unknown }).fileId;
      if (e.type !== "image" || typeof fileId !== "string" || out[fileId]) continue;
      const f = blobs.file(this.id, fileId);
      if (f) out[fileId] = { hash: f.hash, mime: f.mime, size: f.size };
    }
    return out;
  }

  /** v2 sessions subscribed to this board. */
  readonly v2 = new Set<V2Sub>();

  /**
   * Adds a v2 subscriber and sends it where the board stands; nothing can commit in between. With a usable `since`
   * (same epoch, at or after the GC horizon, not ahead) that is one resume delta of everything changed after it
   * (tombstones and deleted blocks included). Send a snapshot when the resume delta exceeds the element or byte limit.
   */
  v2Subscribe(sub: V2Sub, since?: Since): void | Promise<void> {
    const row = this.canon.board(this.id) ?? this.canon.createBoard(this.id, { now: Date.now() });
    if (since && resumable(row, since)) {
      const changed = this.canon.elements(this.id, { since: since.rev, includeDeleted: true }).map((s) => s.element);
      if (changed.length <= SNAPSHOT_PART_ELEMENTS) {
        const delta: ServerMessageV2 = {
          type: "delta",
          board: this.id,
          rev: row.rev,
          from: since.rev,
          tx: null,
          elements: changed,
          blocks: this.canon.blocksSince(this.id, since.rev),
          files: this.filesFor(changed, since.rev),
          comments: this.core.comments?.since(this.id, since.rev) ?? [],
        };
        const wire = JSON.stringify(delta);
        if (frameFits(wire)) {
          sub.send(wire);
          this.metrics.deltaBytes += Buffer.byteLength(wire);
          this.metrics.resumed++;
          if (!sub.closed) this.v2.add(sub);
          return;
        }
      }
    }
    let capture = this.streaming;
    if (!capture || capture.rev !== row.rev || capture.epoch !== row.epoch) {
      capture = this.captureSnapshot(row);
    }
    this.metrics.full++;
    const stream = capture.frames();
    if (!sub.sendSnapshot) {
      for (const wire of stream) sub.send(wire);
      if (!sub.closed) this.v2.add(sub);
      return;
    }
    const done = sub.sendSnapshot(stream);
    if (!sub.closed) this.v2.add(sub);
    this.streaming = capture;
    capture.readers++;
    return done.finally(() => {
      if (--capture.readers === 0 && this.streaming === capture) this.streaming = undefined;
    });
  }

  // Share the captured SQLite rows only while readers are draining this revision.
  // A newer revision replaces the reference without changing older iterators.
  private streaming: ReturnType<Live["captureSnapshot"]> | undefined;

  private captureSnapshot(row: BoardRow) {
    const bare = this.emptySnapshot(row);
    const first = this.snapshotMetadata(bare);
    const firstBytes = Buffer.byteLength(JSON.stringify(first));
    const bareBytes = Buffer.byteLength(JSON.stringify(bare));
    // Old stores may have indivisible metadata or elements. Isolate each on output only.
    // Preserve the normal budget for every new write and every splittable snapshot.
    const legacyLimit = 2 * MAX_MESSAGE_BYTES;
    if (firstBytes > legacyLimit) throw new BoardError("Snapshot metadata exceeds 8 MiB. Export via HTTP to recover.");
    let part: CanonicalElement[] = [];
    const parts = [part];
    let bytes = firstBytes;
    for (const { element } of this.canon.elements(this.id)) {
      const elementBytes = Buffer.byteLength(JSON.stringify(element));
      if (bareBytes + elementBytes > legacyLimit)
        throw new BoardError("Snapshot element exceeds 8 MiB. Export via HTTP to recover.");
      if (part.length >= SNAPSHOT_PART_ELEMENTS || bytes + elementBytes + Number(part.length > 0) > MAX_MESSAGE_BYTES) {
        part = [];
        parts.push(part);
        bytes = bareBytes;
      }
      bytes += elementBytes + Number(part.length > 0); // JSON array separator
      part.push(element);
    }
    // Capture the revision and part boundaries before subscribing. Drains serialize one captured part at a time.
    const metrics = this.metrics;
    function* frames() {
      for (const [i, part] of parts.entries()) {
        const msg: SnapshotFrame = {
          ...(i === 0 ? first : bare),
          part: i + 1,
          parts: parts.length,
          elements: part,
        };
        const wire = JSON.stringify(msg);
        metrics.snapshotBytes += Buffer.byteLength(wire);
        yield wire;
      }
    }
    return { epoch: row.epoch, rev: row.rev, readers: 0, frames };
  }

  changeComments(change: DiscussionChange, who: Author, epoch?: string) {
    return this.run(() => {
      const comments = this.core.comments;
      if (!comments) throw Error("Comments unavailable");
      const row = this.canon.board(this.id);
      if (!row || row.archived || (epoch !== undefined && epoch !== row.epoch))
        return { review: comments.read(this.id), conflict: true };
      const ack = comments.commit(this.id, change, who);
      if (ack) this.afterCommit(() => this.committed(ack));
      return { review: comments.read(this.id), conflict: !ack };
    });
  }

  /** Publish an upload as its own revision. Only immutable bytes may be staged before the commit. */
  publishFile(fileId: string, bytes: Uint8Array, mime: string, who: Author) {
    return this.run(() => {
      const blobs = this.blobs;
      if (!blobs) throw new Error("File storage unavailable");
      const blob = blobs.put(bytes, mime);
      const id = fileId || blob.hash;
      const existing = blobs.file(this.id, id);
      if (existing?.hash === blob.hash) return existing;
      const { ref, ack } = this.canon.atomic(() => {
        const row = this.canon.board(this.id);
        if (!row) throw new Error("Board missing during file upload");
        const at = Date.now();
        const ref = blobs.attach(this.id, id, blob.hash, at);
        const rev = row.rev + 1;
        const tx = crypto.randomUUID();
        const ack: Ack = { ok: true, board: this.id, epoch: row.epoch, rev, tx, ...who, results: [], elements: [] };
        this.canon.setRev(this.id, rev, at);
        this.canon.recordTx({
          board: this.id,
          epoch: row.epoch,
          rev,
          txId: tx,
          ...who,
          at,
          summary: { ops: { "file.attach": 1 }, fileId: id, hash: blob.hash },
          ack: { rev, results: [], elements: [] },
        });
        return { ref, ack };
      });
      this.afterCommit(() => this.committed(ack, undefined, true));
      return ref;
    });
  }

  /** One v2 transaction from `sub`, in the board's queue: committed and published (deltas to the others). */
  v2Transact(sub: V2Sub, m: Extract<ClientMessageV2, { type: "tx" }>): Promise<ServerMessageV2> {
    return this.run(() => this.v2Commit(sub, m));
  }

  /** Commits a v2 transaction and answers it with ack or nack. */
  private v2Commit(
    sub: V2Sub,
    m: Extract<ClientMessageV2, { type: "tx" }>,
    preview = false,
    images: object[] = [],
    /** The ops were derived from shorthand (agentTx) and may be split to fit the count and byte limits. */
    chunked = false,
  ): ServerMessageV2 {
    const nack = (code: NackCodeV2, message: string, rev?: number): ServerMessageV2 => ({
      type: "nack",
      board: this.id,
      id: m.id,
      code,
      message,
      retryable: RETRYABLE_NACKS.has(code),
      ...(rev === undefined ? {} : { rev }),
    });
    // A transaction sent as ops keeps the limit; a change derived from shorthand is split inside one commit.
    if (tooManyOps(m.ops) && !chunked) return nack("too_large", `at most ${MAX_OPS} ops per transaction`);
    // Image bytes never travel in v2 messages: a client uploads the file (POST /b/<board>/files) and sends fileId.
    const inline = m.ops.flatMap((op) => inlineImageIds(op));
    if (inline.length)
      return nack(
        "invalid",
        `inline image data (customData.agentFile) on ${inline.join(", ")}: upload the file to /b/${this.id}/files and send only fileId`,
      );
    const inverse = serverUndo(sub) ? this.undo.prepare(m.ops) : null;
    const options = (stagedFiles?: number): TxOptions => ({
      create: true,
      sizeProblem: (ack) => this.writeSizeProblem(ack, !chunked, !!stagedFiles),
      hasFile: (id) => {
        if (!this.blobs) return true;
        const ref = this.blobs.file(this.id, id);
        return !!ref && Bun.file(this.blobs.path(ref.hash)).size === ref.size;
      },
      ...(stagedFiles === undefined ? {} : { stagedFiles }),
    });
    /** One applied change: `out` answers the request, `chunks` are the transactions to publish. */
    const commit = (stagedFiles?: number): { out: TxOutcome; chunks: Ack[] } => {
      const txOptions = options(stagedFiles);
      if (chunked && tooManyOps(m.ops)) {
        return this.commitChunks(m, sub, txOptions);
      }
      const out = applyTx(
        this.canon,
        this.id,
        {
          id: m.id,
          client: sub.client.id,
          actor: sub.actor,
          ops: m.ops,
          ...(m.ifRev === undefined ? {} : { ifRev: m.ifRev }),
        },
        txOptions,
      );
      if (chunked && m.ops.length && !out.ok && out.code === "too_large") return this.commitChunks(m, sub, txOptions);
      return { out, chunks: out.ok ? [out] : [] };
    };
    // Publish only after the scene and its file mappings commit together.
    const importScene = () => {
      const blobs = this.blobs;
      if (!blobs) throw new BoardError("File storage unavailable");
      let outcome: TxOutcome | undefined;
      const rejected = {};
      try {
        return this.canon.atomic(() => {
          try {
            for (const image of images) detachMedia(image, blobs, this.id, { strict: true });
          } catch (e) {
            throw new BoardError(e instanceof Error ? e.message : String(e));
          }
          const row = this.canon.board(this.id)!;
          const applied = commit(blobs.files(this.id, row.rev).length);
          outcome = applied.out;
          if (!outcome.ok || outcome.duplicate) throw rejected;
          return applied;
        });
      } catch (e) {
        if (e === rejected && outcome) return { out: outcome, chunks: [] };
        throw e;
      }
    };
    const { out, chunks } = images.length ? importScene() : commit();
    if (!preview && !out.ok) this.metrics.rejected++;
    if (!preview && out.ok && out.duplicate) this.metrics.duplicate++;
    if (!out.ok) return nack(out.code, out.message, out.rev);
    if (!preview && !out.duplicate && !out.noop) {
      // Published first: committed() updates the canonical map the raw model is projected from.
      for (const ack of chunks) this.afterCommit(() => this.committed(ack, sub, images.length > 0));
      this.afterCommit(() => this.adopt(out, m.ops));
      if (inverse) this.undo.recorded(sub.client.id, inverse, m.undoGroup);
    }
    return ackMessage(out);
  }

  // Internal IDs must not reserve predictable follow-up request IDs such as "import-1".
  // Publish per-revision deltas but retain one replayable receipt under the caller's ID.
  private commitChunks(
    m: Extract<ClientMessageV2, { type: "tx" }>,
    who: V2Sub,
    options: TxOptions,
  ): { out: TxOutcome; chunks: Ack[] } {
    let refused: TxOutcome | undefined;
    try {
      return this.canon.atomic(() => {
        const { acks, nack } = applyChunked(
          this.canon,
          this.id,
          {
            id: crypto.randomUUID(),
            client: who.client.id,
            actor: who.actor,
            ...(m.ifRev === undefined ? {} : { ifRev: m.ifRev }),
          },
          m.ops,
          options,
        );
        if (nack) {
          refused = nack;
          throw nack;
        }
        if (acks.some((ack) => ack.duplicate || ack.tx === m.id))
          throw new BoardError("Internal transaction ID collision", 409);
        const out = covering(m.id, acks);
        const ops: Record<string, number> = {};
        for (const op of m.ops) ops[op.op] = (ops[op.op] ?? 0) + 1;
        this.canon.recordTx(
          {
            board: this.id,
            epoch: out.epoch,
            rev: out.rev,
            client: who.client.id,
            txId: m.id,
            actor: who.actor,
            at: Date.now(),
            summary: { ops, changed: out.elements.length, chunks: acks.length },
            ack: { rev: out.rev, results: out.results, elements: out.elements, blocks: out.blocks },
          },
          true,
        );
        return { chunks: acks, out };
      });
    } catch (e) {
      if (refused && e === refused) {
        const rev = this.canon.board(this.id)?.rev;
        return { out: { ...refused, ...(rev === undefined ? {} : { rev }) }, chunks: [] };
      }
      throw e;
    }
  }

  /** Per-client undo and redo stacks for v2 sessions with the `server-undo` cap. */
  readonly undo: BoardUndo;

  /** The session's undo and redo buttons. */
  v2History(sub: V2Sub, conflict: readonly string[] = []): ServerMessageV2 {
    return {
      type: "history",
      board: this.id,
      ...this.undo.history(sub.client.id),
      ...(conflict.length ? { conflict } : {}),
    };
  }

  /**
   * Undoes (or redoes) the session's client's last step as a new transaction from that client, published like any
   * commit (a delta to every v2 subscriber, the requester included: it has no client tx id to ack). Answers history.
   */
  v2Undo(sub: V2Sub, from: "undo" | "redo"): Promise<ServerMessageV2> {
    return this.run(() => this.v2UndoNow(sub, from));
  }

  private v2UndoNow(sub: V2Sub, from: "undo" | "redo"): ServerMessageV2 {
    const client = sub.client.id;
    const taken = this.undo.take(client, from);
    const ops = taken?.ops ?? [];
    let conflict: string[] = [];
    if (ops.length) {
      const inverse = this.undo.prepare(ops);
      const out = applyTx(
        this.canon,
        this.id,
        { id: crypto.randomUUID(), client, actor: sub.actor, ops },
        { create: true },
      );
      if (out.ok) {
        this.afterCommit(() => this.committed(out));
        this.afterCommit(() => this.adopt(out, ops));
        this.undo.done(client, from === "undo" ? "redo" : "undo", inverse);
        conflict = taken?.conflict ?? [];
        if (conflict.length)
          this.log(
            `${this.id} ${from} for ${client} deleted elements another client had changed: ${conflict.join(", ")}`,
          );
      } else this.log(`${this.id} ${from} for ${client} failed: ${out.message}`);
    }
    return this.v2History(sub, conflict);
  }

  /** A v2 transaction's result enters the raw model as the store holds it, so v1 REST, undo and derivation agree. */
  private adopt(ack: Ack, ops: readonly Op[]): void {
    this.store.adopt([], [], ack.blocks ?? []);
    this.project(ack.elements.map((e) => e.id));
    for (const { id, block } of ack.blocks ?? []) {
      if (block) this.seenBlocks.set(id, this.store.blocks.get(id));
      else this.seenBlocks.delete(id);
    }
    for (const op of ops) {
      if (op.op !== "snapshot.save") continue;
      const row = this.canon.snapshot(this.id, op.name);
      if (!row) continue;
      const snap = rawSnapshot(row, (e) => this.inline(e, row.name));
      this.store.adoptSnapshot(snap);
      this.seenSnapshots.set(op.name, snap);
    }
  }

  private async deriveOps(model: Board) {
    const raw = new Map(model.elements);
    const changed = [...raw].flatMap(([id, el]) => (this.seen.get(id) === el ? [] : [id]));
    const removed = [...this.seen.keys()].filter((id) => !raw.has(id));
    const blocks = new Map(model.blocks);
    const putBlocks = [...blocks.values()].filter((b) => this.seenBlocks.get(b.id) !== b);
    const dropBlocks = [...this.seenBlocks.keys()].filter((id) => !blocks.has(id));
    const saveSnapshots = [...model.snapshots].flatMap(([name, snap]) =>
      this.seenSnapshots.get(name) === snap ? [] : [name],
    );

    // The layout SDK may iterate on coordinates. Reject non-finite values
    // before conversion so a malformed edit cannot monopolize the board queue.
    for (const id of changed) {
      const el = raw.get(id);
      if (!el) continue;
      for (const field of ["x", "y", "width", "height", "angle"]) {
        const value = el[field];
        if (typeof value === "number" && !Number.isFinite(value))
          throw new BoardError(`Invalid geometry: ${id}.${field} must be finite`, 400);
      }
    }
    const { ops, prepared } =
      changed.length || removed.length
        ? await ingest(
            { changed, removed, raw: raw as ReadonlyMap<string, RawElement>, canonical: new Map(this.prepared) },
            this.convert,
          )
        : { ops: [] as Op[], prepared: 0 };
    // A block's source and geometry commit together; snapshots see the state after this derivation.
    ops.push(
      ...putBlocks.map((block): Op => ({ op: "block.put", block })),
      ...dropBlocks.map((id): Op => ({ op: "block.delete", id })),
      ...saveSnapshots.map((name): Op => ({ op: "snapshot.save", name })),
    );
    return { ops, changed, removed, putBlocks, dropBlocks, saveSnapshots, prepared };
  }

  // Prepare shorthand against an isolated projection. Neither async layout nor a preview mutates the live board.
  agentTx(
    who: Author,
    input: Extract<ClientMessageV2, { type: "tx" }>,
    preview: boolean,
    edit?: (draft: Board, images: object[]) => Promise<void>,
    ifEpoch?: string,
  ) {
    return this.run(async () => {
      let m = input;
      const images: object[] = [];
      const sub: V2Sub = { client: { id: who.client, kind: "agent" }, actor: who.actor, send() {} };
      const row = this.canon.board(this.id);
      if (!row) throw new BoardError("No board", 404);
      // Check inside the queue, before replaying a receipt from another history.
      if (row.archived || (ifEpoch !== undefined && row.epoch !== ifEpoch))
        return {
          type: "nack" as const,
          code: "precondition_failed",
          message: "Board history changed. Read a fresh export.",
          rev: row.rev,
        };
      const retry = this.canon.findTx(this.id, who.client, m.id);
      if (edit && retry) {
        if (!preview) this.metrics.duplicate++;
        const ack = retry.ack as Partial<Ack>;
        return {
          type: "ack" as const,
          rev: retry.rev,
          elements: ack.elements ?? [],
          blocks: ack.blocks ?? [],
          results: ack.results ?? [],
          duplicate: true,
        };
      }
      if (edit) {
        if (m.ifRev !== undefined && row.rev !== m.ifRev) {
          if (!preview) this.metrics.rejected++;
          return { type: "nack" as const, code: "precondition_failed", message: "Revision changed", rev: row.rev };
        }
        const draft = new Board();
        draft.restore(this.store.save());
        await edit(draft, images);
        const { ops } = await this.deriveOps(draft);
        if (!ops.length && !images.length) {
          // A retry must not re-derive a previously empty clear against newer work.
          const ack = { rev: row.rev, elements: [], blocks: [], results: [] };
          if (!preview)
            this.canon.recordTx(
              {
                board: this.id,
                epoch: row.epoch,
                rev: row.rev,
                txId: m.id,
                ...who,
                at: Date.now(),
                summary: { ops: {}, changed: 0 },
                ack,
              },
              true,
            );
          return { type: "ack" as const, ...ack };
        }
        m = { ...m, ops };
      }
      if (!preview) return this.v2Commit(sub, m, false, images, edit !== undefined);
      // Roll back even the transaction receipt. Suppress all post-commit publication.
      const rollback = {};
      let result: ServerMessageV2 | undefined;
      try {
        this.canon.atomic(() => {
          result = this.v2Commit(sub, m, true, images, edit !== undefined);
          throw rollback;
        });
      } catch (e) {
        if (e !== rollback) throw e;
      }
      return result!;
    });
  }
  agentState(since?: number, portable = false) {
    const row = this.canon.board(this.id);
    if (!row) throw new BoardError("No board", 404);
    const elements = this.canon
      .elements(this.id, since === undefined ? {} : { since, includeDeleted: true })
      .map((r) => r.element);
    return {
      rev: row.rev,
      epoch: row.epoch,
      elements,
      blocks: since === undefined ? this.canon.blocks(this.id) : this.canon.blocksSince(this.id, since),
      files: portable && this.blobs ? filesOf(elements, this.blobs, this.id) : this.filesFor(elements, since),
      comments:
        since === undefined
          ? (this.core.comments?.read(this.id).threads ?? [])
          : (this.core.comments?.since(this.id, since) ?? []),
    };
  }

  /**
   * Derives what changed in the raw model since the last commit (elements, blocks, snapshots) and commits it as
   * `who`; then the raw model shows the store's state for everything touched. Throws (nothing committed, nothing
   * marked handled) when conversion or the commit fails.
   */
  private async derive(who: Author): Promise<void> {
    const t0 = performance.now();
    const { ops, changed, removed, putBlocks, dropBlocks, saveSnapshots, prepared } = await this.deriveOps(this.store);
    const acks = ops.length ? this.commit(ops, who) : [];

    // Each transaction is published even if another's publishing failed; a rebuilt raw model needs no marking.
    let rebuilt = false;
    for (const ack of acks) rebuilt = !this.afterCommit(() => this.committed(ack)) || rebuilt;
    if (!rebuilt)
      this.afterCommit(() => {
        // The raw model shows everything this write touched as the store now holds it (a projection: the same after
        // a restart), including what the write changed but did not commit (no change) or the store rejected.
        this.project([...changed, ...removed, ...acks.flatMap((a) => a.elements.map((e) => e.id))]);
        for (const b of putBlocks) this.seenBlocks.set(b.id, b);
        for (const id of dropBlocks) this.seenBlocks.delete(id);
        for (const name of saveSnapshots) {
          const row = this.canon.snapshot(this.id, name);
          if (!row) continue;
          const snap = rawSnapshot(row, (e) => this.inline(e, row.name));
          this.store.adoptSnapshot(snap);
          this.seenSnapshots.set(name, snap);
        }
      });
    const elements = acks.flatMap((a) => a.elements);
    if (!elements.length) return;
    const ms = (performance.now() - t0).toFixed(1);
    const up = elements.filter((e) => !e.isDeleted).length;
    this.log(`${this.id} rev ${this.rev}: ${up} up, ${elements.length - up} removed, ${prepared} prepared (${ms} ms)`);
  }
}

export class Registry implements Boards {
  private readonly live = new Map<string, Live>();
  private readonly subscribed = new Map<Viewer, Set<Live>>();
  private readonly core: Core;

  /**
   * `saver` reads boards from the legacy boards folder that the store does not have yet (never writes them).
   * Without `core` the boards live in an in-memory store.
   */
  constructor(
    private readonly convert: Convert,
    private readonly log: Log = () => {},
    private readonly relay?: Remote,
    private readonly saver?: BoardSaver,
    private readonly decorate?: Decorate,
    core?: Core,
  ) {
    this.core = core ?? { store: new SqliteStore(openDatabase(":memory:")) };
  }

  readonly instance = crypto.randomUUID();
  registerClient(client: ClientInfo) {
    const store = this.core.store;
    if (store instanceof SqliteStore)
      store.db
        .query(
          "INSERT INTO clients(id,kind,name,version,last_seen) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,name=excluded.name,version=excluded.version,last_seen=excluded.last_seen",
        )
        .run(client.id, client.kind, client.name ?? "", client.version ?? "", Date.now());
  }
  readonly metrics = new Metrics();
  status() {
    return [...this.live]
      .filter(([id]) => this.exists(id))
      .map(([id, b]) => ({
        ...this.info(id),
        rev: this.revision(id)?.rev,
        sessions: [...b.v2].map((s) => ({
          id: s.id,
          client: s.client.id,
          kind: s.client.kind,
          version: s.client.version ?? null,
          role: "owner",
          lastAck: s.acked?.get(id) ?? null,
        })),
      }));
  }
  prometheus() {
    const sessions = new Set([...this.live.values()].flatMap((b) => [...b.v2]));
    return this.metrics.text(sessions.size, this.core.storeDir);
  }
  private readonly loadErrors = new Map<string, string>();
  audit(board: string, after: number, limit: number) {
    return this.core.store.board(board) ? this.core.store.audit(board, after, limit) : null;
  }
  importFailures() {
    return [...this.loadErrors]
      .map(([board, reason]) => ({ board, reason }))
      .concat([...this.live].flatMap(([board, b]) => (b.importError ? [{ board, reason: b.importError }] : [])));
  }
  exists(id: string) {
    const row = this.core.store.board(id);
    return row ? !row.archived : !!this.saver?.has(id);
  }
  lastHumanEdit(id: string) {
    return this.core.store.lastHumanEdit(id);
  }
  revision(id: string) {
    return this.core.store.board(id);
  }
  archived() {
    return this.core.store.archivedIds();
  }
  async lifecycle(id: string, action: "create" | "archive" | "restore") {
    if (!isLocalBoardId(id)) throw new BoardError("Invalid board ID");
    const store = this.core.store;
    if (action === "restore") {
      if (!store.board(id)?.archived) throw new BoardError("No such archive", 404);
      store.atomic(() => {
        store.rotateEpoch(id);
        store.setArchived(id, false);
      });
      return { id, archived: false };
    }
    if (action === "create") {
      if (store.board(id) || this.saver?.has(id)) throw new BoardError("Board already exists", 409);
      const row = store.createBoard(id, { now: Date.now() });
      return { id, epoch: row.epoch, rev: row.rev };
    }
    if (!this.exists(id)) throw new BoardError("Board not found", 404);
    const live = this.get(id);
    if (!(await this.open(id))) throw new BoardError("Cannot archive a damaged import", 409);
    return live.run(() => {
      store.setArchived(id, true);
      this.live.delete(id);
      for (const peer of [...live.v2, ...live.viewers, ...live.reviewers]) {
        try {
          peer.close?.(4404, "Board archived");
        } catch {
          this.log(`${id}: failed to close archived subscriber`);
        }
      }
      live.v2.clear();
      live.viewers.clear();
      live.reviewers.clear();
      return { id, archived: true };
    });
  }

  get(id: string): Live {
    if (this.core.store.board(id)?.archived) throw new BoardError("Board archived", 404);
    let b = this.live.get(id);
    if (!b) {
      if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
      const stored = this.core.store.board(id) !== null;
      const rejected: Rejection[] = [];
      let legacy: SavedBoard | undefined;
      try {
        legacy = stored ? undefined : this.saver?.load(id, rejected);
        this.loadErrors.delete(id);
      } catch (error) {
        this.loadErrors.set(id, String(error));
        throw error;
      }
      b = new Live(id, this.convert, this.log, this.core, this.metrics, legacy, this.decorate);
      if (legacy && rejected.length) {
        b.importError = rejected.map((r) => r.reason).join("; ");
        b.store.load(legacy);
      }
      this.live.set(id, b);
      this.log(`board ${id} ${stored ? "restored" : legacy ? "found in the legacy boards folder" : "created"}`);
    }
    b.lastUsed = Date.now();
    return b;
  }

  unloadIdle(now = Date.now(), timeout = 15 * 60_000) {
    const unloaded: string[] = [];
    for (const [id, b] of this.live) {
      if (b.busy) b.lastUsed = now;
      else if (now - b.lastUsed >= timeout) {
        this.live.delete(id);
        unloaded.push(id);
      }
    }
    return unloaded;
  }

  /** Resolves when every live board has committed its pending derivation (call before exiting). */
  async settled(): Promise<void> {
    await Promise.all([...this.live.values()].map((b) => b.settled()));
  }

  camera(id: string, body: Record<string, unknown>) {
    return this.get(id).camera(body);
  }

  board(id: string): Board {
    return this.get(id).store;
  }

  /** Resolves once the board is open: a board only the legacy folder has is imported first (see Live.ready). */
  async open(id: string): Promise<boolean> {
    return (await this.get(id).ready()) ?? true;
  }

  /** A v1 change of the board model, committed as `who` before it resolves (rejects with the commit's error). */
  write<T>(id: string, job: (b: Board) => T | Promise<T>, who: Author): Promise<T> {
    return this.get(id).write(job, who);
  }

  change(id: string, job: () => Promise<BoardChange | undefined>, who: Author = ENGINE): Promise<void> {
    return this.get(id).writer.applyChange(job, who);
  }

  reset<T>(id: string, job: () => T, who: Author = ENGINE): Promise<T> {
    return this.get(id).writer.reset(job, who);
  }

  info(id: string): BoardInfo {
    const b = this.live.get(id) ?? this.get(id);
    return { id, elements: b.store.elements.size, viewers: b.viewers.size + b.v2.size };
  }

  list(): BoardInfo[] {
    const live = new Set(this.live.keys());
    const archived = new Set(this.archived());
    const active = [...live].filter((id) => this.exists(id)).map((id) => this.info(id));
    const stored = this.core.store
      .boardList()
      .filter((b) => !live.has(b.id) && !archived.has(b.id))
      .map((b) => ({ ...b, viewers: 0 }));
    const known = new Set([...live, ...archived, ...stored.map((b) => b.id)]);
    return active.concat(stored, this.saver?.list(known) ?? []);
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

  /**
   * Subscribes a v2 session to a local board: waits for a restored board's first derivation, then sends the
   * snapshot and starts deltas. Throws when the board id is invalid or its saved scene cannot be loaded.
   */
  async v2Subscribe(sub: V2Sub, id: string, since?: Since, create = false): Promise<void> {
    if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
    if (!create && !this.exists(id)) throw new BoardError(`Board ${id} not found`, 404);
    const b = this.get(id);
    const ready = b.ready();
    if (ready && !(await ready)) throw new Error("Saved scene could not be prepared");
    if (sub.closed) return;
    b.v2.delete(sub);
    return b.v2Subscribe(sub, since);
  }

  /** Presence is session-local, never part of a snapshot or a revision. */
  v2Presence(sub: V2Sub, id: string, state: import("../protocol/v2.ts").PresenceState & { left?: boolean }) {
    const board = this.live.get(id);
    if (!board?.v2.has(sub) || !sub.id || !sub.caps?.includes("presence")) return;
    const { cursor, selection, editing, viewport, left } = state;
    const data = JSON.stringify({
      type: "presence",
      board: id,
      session: sub.id,
      client: sub.client,
      cursor,
      selection,
      editing,
      viewport,
      left,
    });
    for (const peer of board.v2) if (peer !== sub && peer.caps?.includes("presence")) peer.send(data);
  }

  /** Stops one board's deltas to a v2 session, or all of them (the session ended). */
  v2Unsubscribe(sub: V2Sub, id?: string): void {
    for (const b of this.live.values())
      if (id === undefined || b.id === id) {
        this.v2Presence(sub, b.id, { left: true });
        b.v2.delete(sub);
      }
  }

  /** Whether the v2 session is subscribed to the board. */
  v2Subscribed(sub: V2Sub, id: string): boolean {
    return this.live.get(id)?.v2.has(sub) ?? false;
  }

  /** A v2 transaction on a board the session is subscribed to. */
  v2Transact(sub: V2Sub, m: Extract<ClientMessageV2, { type: "tx" }>): Promise<ServerMessageV2> {
    return this.get(m.board).v2Transact(sub, m);
  }

  /** Server undo or redo for a session with the `server-undo` cap; answers its history. */
  v2Undo(sub: V2Sub, id: string, from: "undo" | "redo"): Promise<ServerMessageV2> {
    return this.get(id).v2Undo(sub, from);
  }

  /** The session's undo and redo buttons on a board. */
  v2History(sub: V2Sub, id: string): ServerMessageV2 {
    return this.get(id).v2History(sub);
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
  async onClient(
    v: Viewer,
    board: string,
    m: Exclude<ClientMessage, { type: "preview" }>,
    who: Author = v.author ?? MOD,
  ): Promise<void> {
    if (m.type === "subscribe") return this.subscribe(v, board);
    if (m.type === "unsubscribe") return Promise.resolve(this.unsubscribe(v, board));
    if (splitBoard(board).machine !== null) return Promise.resolve(this.relay?.send(board, m));
    const { writer } = this.get(board);
    if (m.type === "ops") return writer.apply(m.ops, m.history !== "local", who);
    return m.type === "undo" ? writer.undo(who) : writer.redo(who);
  }
}
