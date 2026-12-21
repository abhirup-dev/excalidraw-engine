// SQLite holds board state. Shorthand edits build an isolated draft in the same per-board queue
// as socket edits, then commit the derived operations through the same transaction path.

import { layerOrder } from "../board/order.ts";
import { rawView } from "../board/shorthand.ts";
import { cameraShot } from "../board/shot.ts";
import { Board, type BoardElement, BoardError, type SavedState, type Snapshot } from "../board/store.ts";
import { isBoardId as isLocalBoardId } from "../protocol/elements.ts";
import type { CanvasElement } from "../canvas/types.ts";
import type { BlobStore } from "../core/blobs.ts";
import type { Comments, DiscussionChange } from "../core/comments.ts";
import { resumable } from "../core/gc.ts";
import { ingest, type PrepareFn } from "../core/ingest.ts";
import { attachMedia, detachMedia, filesOf, inlineImageIds } from "../core/media.ts";
import { openDatabase } from "../core/schema.ts";
import { type BoardRow, SqliteStore, type Store } from "../core/store.ts";
import { type Ack, applyChunked, applyTx, type Op, type TxOptions, type TxOutcome } from "../core/tx.ts";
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
import { Metrics } from "./metrics.ts";
import { BoardUndo, type Direction } from "./undo.ts";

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

export class WriteTooLarge extends Error {}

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

/** The SDK step for a subset of raw elements: complete elements (generated labels included), any order. */
export type Convert = PrepareFn;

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

const historyChanged = (rev?: number) => ({
  type: "nack" as const,
  code: "precondition_failed",
  message: "Board history changed. Read a fresh export.",
  rev,
});

const revisionChanged = (rev: number) => ({
  type: "nack" as const,
  code: "precondition_failed",
  message: "Revision changed",
  rev,
});

interface DraftOptions {
  readonly blocks?: boolean;
  readonly snapshot?: string;
  readonly inlineImages?: ReadonlySet<string>;
}

const projectShorthand = (
  canonical: ReadonlyMap<string, CanonicalElement>,
  view: (e: BoardElement) => BoardElement = (e) => e,
): BoardElement[] => {
  const get = (id: string) => canonical.get(id) as unknown as BoardElement | undefined;
  const elements: BoardElement[] = [];
  for (const e of canonical.values()) {
    const raw = rawView(e as unknown as BoardElement, get);
    if (raw) elements.push(view(raw));
  }
  return elements;
};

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

/** Reads canonical state without acquiring a board queue or retaining state between commands. */
class BoardView {
  readonly canon: Store;
  protected readonly blobs: BlobStore | undefined;

  constructor(
    readonly id: string,
    protected readonly core: Core,
  ) {
    this.canon = core.store;
    this.blobs = core.blobs;
  }

  private inline(e: CanonicalElement | BoardElement, snapshot?: string): BoardElement {
    return (this.blobs ? attachMedia(e, this.blobs, this.id, snapshot) : e) as unknown as BoardElement;
  }

  /** A missing or unreadable live image leaves its file reference intact. */
  withImage(e: BoardElement): BoardElement {
    try {
      return this.inline(e);
    } catch {
      return e;
    }
  }

  protected canonicalElements(): Map<string, CanonicalElement> {
    const elements = new Map<string, CanonicalElement>();
    for (const element of this.canon.liveElements(this.id)) elements.set(element.id, element);
    return elements;
  }

  captureElements(): BoardElement[] {
    return this.canon.liveElements(this.id);
  }

  shorthandElements(): BoardElement[] {
    return layerOrder(projectShorthand(this.canonicalElements()));
  }

  shorthandElement(id: string): BoardElement {
    return this.canon.read(() => {
      const get = (key: string): BoardElement | undefined => {
        const element = this.canon.element(this.id, key)?.element;
        return element && !element.isDeleted ? (element as unknown as BoardElement) : undefined;
      };
      const element = get(id);
      const view = element && rawView(element, get);
      if (!view) throw new BoardError(`Element with ID ${id} not found`, 404);
      return this.withImage(view);
    });
  }

  blocks(): DiagramBlock[] {
    return this.canon.blocks(this.id);
  }

  comments() {
    return this.core.comments?.read(this.id).threads ?? [];
  }

  block(id: string): DiagramBlock {
    const block = this.canon.block(this.id, id);
    if (!block) throw new BoardError(`Diagram block "${id}" not found`, 404);
    return block;
  }

  protected readSnapshot(name: string): Snapshot | undefined {
    const row = this.canon.snapshot(this.id, name);
    if (!row) return;
    return {
      name: row.name,
      createdAt: new Date(row.createdAt).toISOString(),
      elements: row.elements.map((e) => this.inline(e, name)),
      ...(row.blocks.length ? { blocks: row.blocks } : {}),
    };
  }

  snapshot(name: string): Snapshot {
    return this.canon.read(() => {
      const snapshot = this.readSnapshot(name);
      if (!snapshot) throw new BoardError(`Snapshot "${name}" not found`, 404);
      return snapshot;
    });
  }

  snapshotList() {
    return this.canon.snapshotList(this.id).map(({ name, createdAt, elementCount }) => ({
      name,
      createdAt: new Date(createdAt).toISOString(),
      elementCount,
    }));
  }

  /**
   * File infos for the image elements in `elements` plus every file re-pointed after revision `since` (all of the
   * board's files when `elements` is omitted).
   */
  protected filesFor(elements?: readonly CanonicalElement[], since?: number): Record<string, FileInfo> {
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
      blocks: since === undefined ? this.blocks() : this.canon.blocksSince(this.id, since),
      files: portable && this.blobs ? filesOf(elements, this.blobs, this.id) : this.filesFor(elements, since),
      comments: since === undefined ? this.comments() : (this.core.comments?.since(this.id, since) ?? []),
    };
  }
}

type Reviewer = { close(code: number, reason: string): void; send(data: string): unknown };
const UNDO_IDLE_MS = 15 * 60_000;

interface UndoHistory {
  readonly undo: BoardUndo;
  expiresAt?: number;
}

class Live extends BoardView {
  private jobs = 0;
  private retired = false;
  get busy() {
    return !!(this.jobs || this.reviewers.size || this.v2.size);
  }
  readonly reviewers = new Set<Reviewer>();
  /** Every change of this board runs here, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    id: string,
    private readonly convert: Convert,
    private readonly log: Log,
    core: Core,
    private readonly metrics: Metrics,
    private readonly release: (live: Live) => void,
    public history: UndoHistory | undefined,
  ) {
    super(id, core);
  }

  retire() {
    this.retired = true;
    this.history = undefined;
    this.streaming = undefined;
  }

  /** A commit stands even if publication or export fails. */
  private publish(ack: Ack, origin?: V2Sub): void {
    try {
      this.committed(ack, origin);
    } catch (e) {
      this.log(`${this.id} warning: a step after commit failed (${String(e)})`);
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

  /** Runs `job` after every change queued before it (one at a time per board). */
  private started = 0;
  run<T>(job: () => T | Promise<T>): Promise<T> {
    if (this.retired) return Promise.reject(new BoardError("Board queue retired", 409));
    const epoch = this.canon.board(this.id)?.epoch;
    this.jobs++;
    const next = this.queue
      .then(() => {
        this.started = performance.now();
        const row = this.canon.board(this.id);
        if (row?.archived) throw new BoardError("Board archived", 404);
        if (row?.epoch !== epoch) throw new BoardError("Board history changed", 409);
        return job();
      })
      .finally(() => {
        this.jobs--;
        this.release(this);
      });
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  camera(body: Record<string, unknown>) {
    const subscribers = this.v2.size;
    if (!subscribers) throw new BoardError("Open the board in a viewer first", 409);
    const scene = body.action === "focus" || body.action === "fit" ? this.canonicalElements() : new Map();
    const shot = cameraShot(body, scene as unknown as ReadonlyMap<string, CanvasElement>);
    const wire = JSON.stringify({ ...shot, board: this.id });
    for (const sub of this.v2) sub.send(wire);
    return { success: true, subscribers, shot };
  }

  /** A missed revision requires a fresh subscription. A failed socket must not
   * prevent the other sockets or the export mirror from receiving this commit. */
  private deliver(peer: Pick<V2Sub, "send" | "close">, rev: number, frame: () => string): void {
    try {
      peer.send(frame());
    } catch (error) {
      this.log(`${this.id} warning: delivery failed at revision ${rev}: ${String(error)}`);
      try {
        peer.close?.(4010, "Resubscribe after missed revision");
      } catch (closeError) {
        this.log(`${this.id} warning: disconnect failed: ${String(closeError)}`);
      }
    }
  }

  /** Sends the v2 delta and notifies the export mirror. */
  private committed(ack: Ack, origin?: V2Sub): void {
    if (ack.noop) return;
    this.history?.undo.observe(ack);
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
    if (this.v2.size) {
      let data: string | undefined;
      const encode = () => {
        if (data !== undefined) return data;
        data = this.encodeDelta(ack);
        return data;
      };
      for (const sub of this.v2)
        if (sub !== origin)
          this.deliver(sub, ack.rev, () => {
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

  private writeSizeProblem(ack: Ack, { socketAck = false, metadataChanged = false } = {}): string | undefined {
    if (socketAck && !frameFits(JSON.stringify(ackMessage(ack, true)))) return sizeMessage;
    if (ack.noop) return;
    const deltaBytes = Buffer.byteLength(this.encodeDelta(ack));
    if (deltaBytes > MAX_MESSAGE_BYTES) return sizeMessage;
    const bare = this.emptySnapshot({ epoch: ack.epoch, rev: Number.MAX_SAFE_INTEGER });
    if ((metadataChanged || ack.blocks?.length) && !frameFits(JSON.stringify(this.snapshotMetadata(bare))))
      return `${sizeMessage} (snapshot metadata)`;
    // A later snapshot must be able to carry each live element on its own.
    const elementBudget = MAX_MESSAGE_BYTES - Buffer.byteLength(JSON.stringify(bare));
    if (
      deltaBytes > elementBudget &&
      ack.elements.some((e) => !e.isDeleted && Buffer.byteLength(JSON.stringify(e)) > elementBudget)
    )
      return `${sizeMessage} (snapshot element)`;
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
    const recoveryLimit = 2 * MAX_MESSAGE_BYTES;
    if (firstBytes > recoveryLimit)
      throw new BoardError("Snapshot metadata exceeds 8 MiB. Export via HTTP to recover.");
    let part: CanonicalElement[] = [];
    const parts = [part];
    let bytes = firstBytes;
    for (const { element } of this.canon.elements(this.id)) {
      const elementBytes = Buffer.byteLength(JSON.stringify(element));
      if (bareBytes + elementBytes > recoveryLimit)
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

  private commitComments(comments: Comments, change: DiscussionChange, who: Author, origin?: Reviewer) {
    const ack = this.canon.atomic(() => {
      const committed = comments.commit(this.id, change, who);
      if (committed) {
        const problem = this.writeSizeProblem(committed, { metadataChanged: true });
        if (problem) throw new WriteTooLarge(problem);
      }
      return committed;
    });
    const review = comments.read(this.id);
    if (ack) {
      this.publish(ack);
      if (this.reviewers.size) {
        const frame = JSON.stringify({
          review: { version: review.version, value: review.value, epoch: ack.epoch },
          conflict: false,
        });
        for (const peer of this.reviewers) if (peer !== origin) this.deliver(peer, ack.rev, () => frame);
      }
    }
    return { ack, review };
  }

  changeComments(change: DiscussionChange, who: Author, epoch?: string, origin?: Reviewer) {
    return this.run(() => {
      const comments = this.core.comments;
      if (!comments) throw Error("Comments unavailable");
      const row = this.canon.board(this.id);
      if (!row || row.archived || (epoch !== undefined && epoch !== row.epoch))
        return { review: comments.read(this.id), conflict: true };
      const { ack, review } = this.commitComments(comments, change, who, origin);
      return { review, conflict: !ack };
    });
  }

  postComment(input: { text: string; ifEpoch: string } & ({ thread: string } | { target: string }), who: Author) {
    const { text, ifEpoch } = input;
    return this.run(() => {
      const row = this.canon.board(this.id);
      if (!row || row.archived) throw new BoardError("Board not found", 404);
      if (row.epoch !== ifEpoch) return { ...historyChanged(row.rev), epoch: row.epoch };
      const comments = this.core.comments;
      if (!comments) throw Error("Comments unavailable");
      const { threads, labels, version } = comments.read(this.id);
      if ("target" in input && this.canon.element(this.id, input.target)?.deletedAt !== null)
        throw new BoardError("Comment target not found", 404);
      const created = Date.now();
      const thread = "thread" in input
        ? threads.find((t) => t.id === input.thread)
        : { id: crypto.randomUUID(), ids: [input.target], messages: [], resolved: false, created };
      if (!thread) throw new BoardError("Thread not found", 404);
      const message = crypto.randomUUID();
      thread.messages.push({ id: message, text, created, links: [] });
      const { ack } = this.commitComments(comments, { version, labels, ops: [{ op: "comment.put", thread }] }, who);
      if (!ack) throw Error("Discussion changed during queued comment");
      return { board: this.id, epoch: ack.epoch, rev: ack.rev, thread: thread.id, message };
    });
  }

  /** Publish an upload as its own revision. A rollback can leave unreferenced bytes for blob GC. */
  publishFile(fileId: string, bytes: Uint8Array, mime: string, who: Author) {
    return this.run(() => {
      const blobs = this.blobs;
      if (!blobs) throw new Error("File storage unavailable");
      const { ref, ack } = this.canon.atomic(() => {
        const blob = blobs.put(bytes, mime);
        const id = fileId || blob.hash;
        const existing = blobs.file(this.id, id);
        if (existing?.hash === blob.hash) return { ref: existing };
        const row = this.canon.board(this.id);
        if (!row) throw new Error("Board missing during file upload");
        const at = Date.now();
        const ref = blobs.attach(this.id, id, blob.hash, at);
        const rev = row.rev + 1;
        const tx = crypto.randomUUID();
        const ack: Ack = { ok: true, board: this.id, epoch: row.epoch, rev, tx, ...who, results: [], elements: [] };
        const problem = this.writeSizeProblem(ack, { metadataChanged: true });
        if (problem) throw new WriteTooLarge(problem);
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
      if (ack) this.publish(ack);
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
    ifEpoch?: string,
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
    const undo = serverUndo(sub) ? (this.history?.undo ?? new BoardUndo(this.canon, this.id)) : undefined;
    const inverse = undo?.prepare(m.ops);
    const options = (stagedFiles?: number): TxOptions => ({
      create: ifEpoch === undefined,
      ...(ifEpoch === undefined ? {} : { ifEpoch }),
      sizeProblem: (ack) => this.writeSizeProblem(ack, { socketAck: !chunked, metadataChanged: !!stagedFiles }),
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
      // Install history before observing the first undoable commit, including a delete.
      if (undo && inverse?.ops.length) this.history ??= { undo };
      for (const ack of chunks) this.publish(ack, sub);
      if (undo && inverse) undo.recorded(sub.client.id, inverse, m.undoGroup);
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

  /**
   * Undoes (or redoes) the session's client's last step as a new transaction from that client, published like any
   * commit (a delta to every v2 subscriber, the requester included: it has no client tx id to ack).
   * With a guard, only skips the refused history entry. Both paths answer history.
   */
  v2Undo(sub: V2Sub, from: Direction, guard?: string): Promise<ServerMessageV2> {
    return this.run(() => this.v2UndoNow(sub, from, guard));
  }

  private v2UndoNow(sub: V2Sub, from: Direction, guard?: string): ServerMessageV2 {
    const client = sub.client.id;
    const undo = this.history?.undo;
    if (guard !== undefined) {
      if (!undo?.skip(client, from, guard))
        return { ...historyFrame(this.id, client, undo), error: "History skip expired. Request undo or redo again." };
      if (undo.empty) this.history = undefined;
      return historyFrame(this.id, client, this.history?.undo);
    }
    const step = undo?.peek(client, from);
    if (!undo || !step) return historyFrame(this.id, client, undo);
    const { ops, conflict } = step;
    if (ops.length) {
      const inverse = undo.prepare(ops);
      const out = applyTx(
        this.canon,
        this.id,
        { id: crypto.randomUUID(), client, actor: sub.actor, ops },
        { create: true, sizeProblem: (ack) => this.writeSizeProblem(ack) },
      );
      if (!out.ok) {
        this.metrics.rejected++;
        this.log(`${this.id} ${from} for ${client} failed: ${out.message}`);
        const skip = out.code === "too_large" ? undo.refuse(client, from) : undefined;
        return { ...historyFrame(this.id, client, undo), error: out.message, ...(skip ? { skip } : {}) };
      }
      undo.done(client, from, inverse);
      this.publish(out);
      if (conflict.length)
        this.log(
          `${this.id} ${from} for ${client} deleted elements another client had changed: ${conflict.join(", ")}`,
        );
    } else undo.done(client, from, null);
    if (undo.empty) this.history = undefined;
    return historyFrame(this.id, client, this.history?.undo, conflict);
  }

  private async deriveOps(model: Board, baseline: SavedState, canonical: ReadonlyMap<string, CanonicalElement>) {
    const raw = model.elements;
    const changed = [...raw].flatMap(([id, el]) => (baseline.elements.get(id) === el ? [] : [id]));
    const removed = [...baseline.elements.keys()].filter((id) => !raw.has(id));
    const putBlocks = [...model.blocks.values()].filter((b) => baseline.blocks.get(b.id) !== b);
    const dropBlocks = [...baseline.blocks.keys()].filter((id) => !model.blocks.has(id));
    const saveSnapshots = [...model.snapshots].flatMap(([name, snap]) =>
      baseline.snapshots.get(name) === snap ? [] : [name],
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
    const ops =
      changed.length || removed.length ? (await ingest({ changed, removed, raw, canonical }, this.convert)).ops : [];
    // A block's source and geometry commit together; snapshots see the state after this derivation.
    ops.push(
      ...putBlocks.map((block): Op => ({ op: "block.put", block })),
      ...dropBlocks.map((id): Op => ({ op: "block.delete", id })),
      ...saveSnapshots.map((name): Op => ({ op: "snapshot.save", name })),
    );
    return ops;
  }

  /** Read the revision and replay receipt before materializing the shorthand scene. */
  private async prepareShorthand(
    who: Author,
    input: Extract<ClientMessageV2, { type: "tx" }>,
    preview: boolean,
    edit: (draft: Board, images: object[]) => Promise<void>,
    ifEpoch: string | undefined,
    options: DraftOptions,
  ) {
    const prepared = this.canon.read(() => {
      const row = this.canon.board(this.id);
      if (!row) throw new BoardError("No board", 404);
      if (row.archived || (ifEpoch !== undefined && row.epoch !== ifEpoch))
        return { reply: historyChanged(row.rev) } as const;
      const retry = this.canon.findTx(this.id, who.client, input.id);
      if (retry) {
        if (!preview) this.metrics.duplicate++;
        const ack = retry.ack;
        return {
          reply: {
            type: "ack" as const,
            rev: retry.rev,
            elements: ack.elements,
            blocks: ack.blocks ?? [],
            results: ack.results,
            duplicate: true,
          },
        } as const;
      }
      if (input.ifRev !== undefined && row.rev !== input.ifRev) {
        if (!preview) this.metrics.rejected++;
        return { reply: revisionChanged(row.rev) } as const;
      }
      const canonical = this.canonicalElements();
      const elements = projectShorthand(canonical, (el) =>
        options.inlineImages?.has(el.id) ? this.withImage(el) : el,
      );
      const snapshot = options.snapshot === undefined ? undefined : this.readSnapshot(options.snapshot);
      const draft = new Board(undefined, undefined, {
        elements,
        blocks: options.blocks === false ? [] : this.canon.blocks(this.id),
        snapshots: snapshot ? [snapshot] : [],
      });
      return { row, canonical, draft } as const;
    });
    if (prepared.reply) return { reply: prepared.reply };
    const { draft, canonical, row } = prepared;
    const baseline = draft.save();
    const images: object[] = [];
    await edit(draft, images);
    const ops = await this.deriveOps(draft, baseline, canonical);
    return { row, images, ops };
  }

  agentTx(
    who: Author,
    input: Extract<ClientMessageV2, { type: "tx" }>,
    preview: boolean,
    edit?: (draft: Board, images: object[]) => Promise<void>,
    ifEpoch?: string,
    draftOptions: DraftOptions = {},
  ) {
    return this.run(async () => {
      let m = input;
      let images: object[] = [];
      let epoch = ifEpoch;
      const sub: V2Sub = { client: { id: who.client, kind: "agent" }, actor: who.actor, send() {} };
      if (edit) {
        const prepared = await this.prepareShorthand(who, input, preview, edit, ifEpoch, draftOptions);
        if (prepared.reply) return prepared.reply;
        const { row, ops } = prepared;
        images = prepared.images;
        if (!ops.length && !images.length) {
          // A retry must not re-derive a previously empty clear against newer work.
          return this.canon.atomic(() => {
            const current = this.canon.board(this.id);
            if (!current || current.archived || current.epoch !== row.epoch) return historyChanged(current?.rev);
            if (current.rev !== row.rev) {
              if (!preview) this.metrics.rejected++;
              return revisionChanged(current.rev);
            }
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
          });
        }
        m = { ...m, ops, ifRev: row.rev };
        epoch = row.epoch;
      } else {
        const row = this.canon.board(this.id);
        if (!row) throw new BoardError("No board", 404);
        if (row.archived || (ifEpoch !== undefined && row.epoch !== ifEpoch)) return historyChanged(row.rev);
      }
      if (!preview) return this.v2Commit(sub, m, false, images, edit !== undefined, epoch);
      // Roll back even the transaction receipt. Suppress all post-commit publication.
      const rollback = {};
      let result: ServerMessageV2 | undefined;
      try {
        this.canon.atomic(() => {
          result = this.v2Commit(sub, m, true, images, edit !== undefined, epoch);
          throw rollback;
        });
      } catch (e) {
        if (e !== rollback) throw e;
      }
      return result!;
    });
  }
}

const historyFrame = (
  board: string,
  client: string,
  undo?: BoardUndo,
  conflict: readonly string[] = [],
): Extract<ServerMessageV2, { type: "history" }> => ({
  type: "history",
  board,
  ...(undo?.history(client) ?? { canUndo: false, canRedo: false }),
  ...(conflict.length ? { conflict } : {}),
});

export interface BoardInfo {
  readonly id: string;
  readonly elements: number;
  readonly viewers: number;
}

export class Registry {
  private readonly live = new Map<string, Live>();
  private readonly idleUndo = new Map<string, UndoHistory & { expiresAt: number }>();
  private readonly core: Core;

  /** Without `core` the boards live in an in-memory store. */
  constructor(
    private readonly convert: Convert,
    private readonly log: Log = () => {},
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
  audit(board: string, after: number, limit: number) {
    return this.core.store.board(board) ? this.core.store.audit(board, after, limit) : null;
  }
  exists(id: string) {
    return this.core.store.board(id)?.archived === false;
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
      if (store.board(id)) throw new BoardError("Board already exists", 409);
      const row = store.createBoard(id, { now: Date.now() });
      return { id, epoch: row.epoch, rev: row.rev };
    }
    if (!this.exists(id)) throw new BoardError("Board not found", 404);
    const live = this.activate(id);
    return live.run(() => {
      store.setArchived(id, true);
      live.history = undefined;
      for (const peer of [...live.v2, ...live.reviewers]) {
        try {
          peer.close?.(4404, "Board archived");
        } catch {
          this.log(`${id}: failed to close archived subscriber`);
        }
      }
      live.v2.clear();
      live.reviewers.clear();
      return { id, archived: true };
    });
  }

  read(id: string) {
    return new BoardView(id, this.core);
  }

  private activate(id: string): Live {
    const row = this.core.store.board(id);
    if (row?.archived) throw new BoardError("Board archived", 404);
    const existing = this.live.get(id);
    if (existing) return existing;
    if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
    const history = this.reconnectHistory(id, Date.now());
    this.idleUndo.delete(id);
    const live = new Live(id, this.convert, this.log, this.core, this.metrics, (b) => this.release(b), history);
    this.live.set(id, live);
    return live;
  }

  private release(live: Live) {
    const { id, history } = live;
    if (live.busy || this.live.get(id) !== live) return;
    this.live.delete(id);
    live.retire();
    if (history) {
      // An agent-only operation can observe history without extending its reconnect window.
      const expiresAt = history.expiresAt ?? Date.now() + UNDO_IDLE_MS;
      this.idleUndo.set(id, { undo: history.undo, expiresAt });
    }
  }

  private reconnectHistory(id: string, now: number): UndoHistory | undefined {
    const history = this.idleUndo.get(id);
    if (history && now < history.expiresAt) return history;
  }

  expireUndo(now = Date.now()) {
    for (const [id, history] of this.idleUndo) if (now >= history.expiresAt) this.idleUndo.delete(id);
  }

  reviewerSubscribe(
    id: string,
    reviewer: Reviewer,
  ): { readonly reviewers: ReadonlySet<Reviewer>; changeComments: Live["changeComments"] } {
    const live = this.activate(id);
    live.reviewers.add(reviewer);
    if (live.history) delete live.history.expiresAt;
    return live;
  }

  reviewerUnsubscribe(id: string, reviewer: Reviewer) {
    const live = this.live.get(id);
    if (live?.reviewers.delete(reviewer)) this.release(live);
  }

  agentTx(...args: Parameters<Live["agentTx"]>) {
    return this.activate(args[1].board).agentTx(...args);
  }

  postComment(id: string, ...args: Parameters<Live["postComment"]>) {
    return this.activate(id).postComment(...args);
  }

  publishFile(id: string, ...args: Parameters<Live["publishFile"]>) {
    return this.activate(id).publishFile(...args);
  }

  /** Resolves when every live board has drained its queue (call before exiting). */
  async settled(): Promise<void> {
    await Promise.all([...this.live.values()].map((b) => b.settled()));
  }

  async camera(id: string, body: Record<string, unknown>) {
    const live = this.live.get(id);
    if (!live?.v2.size) throw new BoardError("Open the board in a viewer first", 409);
    return live.run(() => live.camera(body));
  }

  sessions(id: string) {
    return [...(this.live.get(id)?.v2 ?? [])].map((s) => s.client);
  }

  info(id: string): BoardInfo {
    return { id, elements: this.core.store.liveElementCount(id), viewers: this.live.get(id)?.v2.size ?? 0 };
  }

  list(activity = false) {
    const archived = new Set(this.archived());
    return this.core.store
      .boardList(activity)
      .filter((b) => !archived.has(b.id))
      .map((b) => ({ ...b, viewers: this.live.get(b.id)?.v2.size ?? 0 }));
  }

  /** Sends the current snapshot or resume delta, then subscribes to updates. */
  async v2Subscribe(sub: V2Sub, id: string, since?: Since, create = false): Promise<void> {
    if (!isLocalBoardId(id)) throw new Error(`Invalid board ID "${id}"`);
    if (!create && !this.exists(id)) throw new BoardError(`Board ${id} not found`, 404);
    if (sub.closed) return;
    const live = this.activate(id);
    live.v2.delete(sub);
    try {
      const sent = live.v2Subscribe(sub, since);
      if (live.v2.has(sub) && live.history) delete live.history.expiresAt;
      await sent;
    } catch (error) {
      live.v2.delete(sub);
      throw error;
    } finally {
      this.release(live);
    }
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
        if (!b.v2.has(sub)) continue;
        try {
          this.v2Presence(sub, b.id, { left: true });
        } catch (error) {
          this.log(`${b.id} warning: presence delivery failed: ${String(error)}`);
        }
        b.v2.delete(sub);
        this.release(b);
      }
  }

  /** Whether the v2 session is subscribed to the board. */
  v2Subscribed(sub: V2Sub, id: string): boolean {
    return this.live.get(id)?.v2.has(sub) ?? false;
  }

  /** A v2 transaction on a board the session is subscribed to. */
  v2Transact(sub: V2Sub, m: Extract<ClientMessageV2, { type: "tx" }>): Promise<ServerMessageV2> {
    const live = this.live.get(m.board);
    if (!live?.v2.has(sub)) return Promise.reject(new BoardError(`Subscribe to ${m.board} first`, 409));
    return live.v2Transact(sub, m);
  }

  /** Server undo, redo, or an explicit skip for a session with the `server-undo` cap. */
  v2Undo(sub: V2Sub, id: string, from: Direction, guard?: string): Promise<ServerMessageV2> {
    const live = this.live.get(id);
    if (!live?.v2.has(sub)) return Promise.reject(new BoardError(`Subscribe to ${id} first`, 409));
    return live.v2Undo(sub, from, guard);
  }

  /** The session's undo and redo buttons on a board. */
  v2History(sub: V2Sub, id: string): ServerMessageV2 {
    const history = this.live.get(id)?.history ?? this.reconnectHistory(id, Date.now());
    return historyFrame(id, sub.client.id, history?.undo);
  }
}
