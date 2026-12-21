import { fractionalIndex, byIndex, strictlyOrdered } from "../src/protocol/order.ts";
// excalidraw-binding: binds an Excalidraw editor, through its public
// imperative API only, to a client session. Local editor changes become ops (one transaction per capture); an
// element being drawn, dragged, resized or text-edited is deferred until the gesture ends, and remote changes to it
// are held until then too. Remote changes are applied outside undo (captureUpdate NEVER), with the client's own
// unacknowledged edits laid over them so a remote patch never overwrites a pending edit.
import {
  applySet,
  type CanonicalElement,
  ELEMENT_TYPES,
  elementProblems,
  type FileInfo,
  type Op,
  PROTECTED_FIELDS,
  SERVER_FIELDS,
  SHORTHAND_FIELDS,
} from "../src/protocol/index.ts";
import type { Ack, BoardState, Delta, Nack, PendingTx, SessionOptions } from "./session.ts";

/** An element as the editor holds it (a complete upstream element, as canonical elements are). */
export interface EditorElement {
  readonly index?: unknown;
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly versionNonce: number;
  readonly isDeleted: boolean;
  readonly [field: string]: unknown;
}

/** A file as the editor holds it (BinaryFileData). */
export interface EditorFile {
  readonly id: string;
  readonly mimeType: string;
  readonly dataURL: string;
  readonly created: number;
  readonly [field: string]: unknown;
}

/** The slice of the editor's app state that says which elements are mid-gesture. */
export interface EditorAppState {
  readonly newElement?: { readonly id: string } | null;
  readonly resizingElement?: { readonly id: string } | null;
  readonly editingTextElement?: { readonly id: string } | null;
  readonly selectedElementsAreBeingDragged?: boolean;
  readonly selectedElementIds?: Readonly<Record<string, boolean>>;
}

/** The public ExcalidrawImperativeAPI methods the binding uses. */
export interface EditorApi {
  getSceneElementsIncludingDeleted(): readonly EditorElement[];
  getAppState(): EditorAppState;
  onChange(listener: () => void): () => void;
  updateScene(scene: { elements: readonly EditorElement[]; captureUpdate: "NEVER" }): void;
  getFiles(): Readonly<Record<string, EditorFile>>;
  addFiles(files: EditorFile[]): void;
}

/** How image bytes move: uploaded before the element that uses them is sent, downloaded when a remote one arrives. */
export interface FileTransport {
  upload(file: EditorFile): Promise<void>;
  download(fileId: string, info: FileInfo): Promise<EditorFile | null>;
}

/** What the binding needs from a session (client/session.ts implements it). */
export interface BindingSession {
  transact(ops: readonly Op[]): string;
  readonly pending: readonly PendingTx[];
}

export interface BindingOptions {
  readonly editor: EditorApi;
  /** Repairs bindings and fills defaults before elements reach the editor (restoreElements with repairBindings). */
  readonly restore?: (elements: EditorElement[]) => readonly EditorElement[];
  readonly files?: FileTransport;
  /** Element types the editor can edit. Default: every known type but `selection`. */
  readonly types?: readonly string[];
  /** Pass unsupported elements to the adapter without capturing its changes to them. */
  readonly displayUnknown?: boolean;
  /**
   * Editor changes within this window become one transaction, with each element's changes merged into one op (a
   * slider or a drag's rerouted arrows send ~10 transactions a second, not one per frame). Default 100 ms; 0 sends
   * every change at once.
   */
  readonly coalesceMs?: number;
  readonly timers?: BindingTimers;
  /** Batch diagram redraws for up to this many ms. Omitted for synchronous editors. */
  readonly diagramBatchMs?: number;
  onError?(error: unknown): void;
}

export interface BindingTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: BindingTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Fields never sent in a `set`: identity, clocks, tombstone state, server bookkeeping, and `updated`. */
const NOT_SET: ReadonlySet<string> = new Set([...PROTECTED_FIELDS, ...SHORTHAND_FIELDS, "updated"]);
const BOUND_TEXT_LAYOUT = ["x", "y", "width", "height"];

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const rb = b as Record<string, unknown>;
  return ka.length === Object.keys(rb).length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], rb[k]));
}

/** What a `set` must carry to turn `before` into `after`: changed fields, and fields `after` no longer has. */
export function changes(before: object, after: EditorElement): SetChange {
  const b = before as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(after))
    if (v !== undefined && !NOT_SET.has(k) && !sameValue(b[k], v)) fields[k] = v;
  const unset = Object.keys(b).filter((k) => !NOT_SET.has(k) && b[k] !== undefined && after[k] === undefined);
  // A bound text's layout follows its container; editors measure fonts differently, so it is never sent alone.
  if (after.type === "text" && after.containerId && b.containerId === after.containerId)
    for (const k of BOUND_TEXT_LAYOUT) delete fields[k];
  return { fields, unset: unset.filter((k) => !(after.type === "text" && BOUND_TEXT_LAYOUT.includes(k))) };
}

export interface SetChange {
  readonly fields: Record<string, unknown>;
  readonly unset: string[];
}

const isEmpty = (c: SetChange) => !Object.keys(c.fields).length && !c.unset.length;

/** Ids the editor is mid-gesture on: their local changes wait, and remote changes to them are held. */
export function activeIds(state: EditorAppState): Set<string> {
  const ids = [state.newElement?.id, state.resizingElement?.id, state.editingTextElement?.id].filter(
    (id): id is string => !!id,
  );
  if (state.selectedElementsAreBeingDragged)
    for (const [id, on] of Object.entries(state.selectedElementIds ?? {})) if (on) ids.push(id);
  return new Set(ids);
}

/** An editor element as a canonical one: no server bookkeeping, shorthand or inline image data. */
function canonical(el: EditorElement): CanonicalElement {
  const out: Record<string, unknown> = { ...el };
  for (const k of [...SERVER_FIELDS, ...SHORTHAND_FIELDS]) delete out[k];
  const custom = out.customData as Record<string, unknown> | undefined;
  if (custom && "agentFile" in custom) {
    const { agentFile: _f, ...rest } = custom;
    if (Object.keys(rest).length) out.customData = rest;
    else delete out.customData;
  }
  return out as unknown as CanonicalElement;
}

/** A canonical element as the editor takes it. */
function editorElement(el: CanonicalElement): EditorElement {
  const out: Record<string, unknown> = { ...el };
  for (const k of SERVER_FIELDS) delete out[k];
  return out as unknown as EditorElement;
}

/**
 * Live elements with a valid fractional index in index order, everything else in place: restore repairs indices
 * from array order, so the array must already be in board order.
 */
export function orderedForRestore(elements: readonly EditorElement[]): EditorElement[] {
  if (strictlyOrdered(elements)) return elements.slice();
  const indexed = (el: EditorElement) => !el.isDeleted && fractionalIndex(el.index) !== null;
  const sorted = elements.filter(indexed).sort(byIndex);
  let cursor = 0;
  return elements.map((el) => (indexed(el) ? (sorted[cursor++] as EditorElement) : el));
}

/** Live elements no longer point at deleted ones (restore treats tombstones as existing ids). */
export function withoutDeletedBindings(
  elements: readonly EditorElement[],
  shouldRepair?: (element: EditorElement) => boolean,
): EditorElement[] {
  const deleted = new Set(elements.filter((e) => e.isDeleted).map((e) => e.id));
  if (!deleted.size) return [...elements];
  return elements.map((el) => {
    if (el.isDeleted || shouldRepair?.(el) === false) return el;
    const next: Record<string, unknown> = { ...el };
    let changed = false;
    if (deleted.has(el.containerId as string)) {
      next.containerId = null;
      changed = true;
    }
    for (const end of ["startBinding", "endBinding"]) {
      const b = el[end] as { elementId?: string } | null | undefined;
      if (b?.elementId && deleted.has(b.elementId)) {
        next[end] = null;
        changed = true;
      }
    }
    const bound = el.boundElements as { id: string }[] | null | undefined;
    if (bound?.some((b) => deleted.has(b.id))) {
      next.boundElements = bound.filter((b) => !deleted.has(b.id));
      changed = true;
    }
    return changed ? (next as EditorElement) : el;
  });
}

/** What the client's unacknowledged transactions do to one element, in order. */
interface Overlay {
  created?: CanonicalElement;
  deleted?: boolean;
  fields: Record<string, unknown>;
  /** Fields pending sets removed (and no later pending set put back). */
  removed: Set<string>;
}

function overlays(pending: readonly PendingTx[]): Map<string, Overlay> {
  const out = new Map<string, Overlay>();
  const at = (id: string) => {
    let o = out.get(id);
    if (!o) out.set(id, (o = { fields: {}, removed: new Set() }));
    return o;
  };
  for (const tx of pending)
    for (const op of tx.ops) {
      if (op.op === "create")
        Object.assign(at(op.element.id), { created: op.element, deleted: false, fields: {}, removed: new Set() });
      else if (op.op === "set") {
        const o = at(op.id);
        for (const k of Object.keys(op.fields)) o.removed.delete(k);
        Object.assign(o.fields, op.fields);
        for (const k of op.unset ?? []) {
          delete o.fields[k];
          o.removed.add(k);
        }
      } else if (op.op === "delete") for (const id of op.ids) at(id).deleted = true;
      else if (op.op === "restore") for (const id of op.ids) at(id).deleted = false;
    }
  return out;
}

/** The element ids `ops` touch. */
function idsOf(ops: readonly Op[]): string[] {
  return ops.flatMap((op) =>
    op.op === "create"
      ? [op.element.id]
      : op.op === "set"
        ? [op.id]
        : op.op === "delete" || op.op === "restore"
          ? op.ids
          : [],
  );
}

const sameContent = (a: EditorElement, b: EditorElement) => {
  const strip = ({ version: _v, versionNonce: _n, updated: _u, ...rest }: EditorElement) => rest;
  return sameValue(strip(a), strip(b));
};

export class ExcalidrawBinding {
  private readonly editor: EditorApi;
  private readonly types: ReadonlySet<string>;
  private session: BindingSession | null = null;
  /** The engine's state, as last heard (snapshot, deltas, acks). */
  private shadow = new Map<string, CanonicalElement>();
  /** The editor's elements as of the last capture or apply. */
  private baseline = new Map<string, EditorElement>();
  /** Held gesture ids. True means the remaining gesture must be discarded. */
  private readonly held = new Map<string, boolean>();
  private fileInfo = new Map<string, FileInfo>();
  private readonly downloaded = new Map<string, string>();
  private readonly fetching = new Set<string>();
  private applying = false;
  private unsubscribe: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly queued = new Set<Op[]>();
  /** Element ids of each transaction sent and not yet acknowledged, by tx id: what a nack reverts. */
  private readonly unacked = new Map<string, string[]>();
  /** The pending coalesced capture, if any. */
  private timer: unknown = null;
  private diagramPaint: { ids: string[]; timer: unknown } | undefined;

  constructor(private readonly opts: BindingOptions) {
    this.editor = opts.editor;
    this.types = new Set(opts.types ?? ELEMENT_TYPES.filter((t) => t !== "selection"));
  }

  /** Session callbacks: spread into the session's options. */
  readonly handlers: Pick<
    SessionOptions,
    "onBeforeEpochChange" | "onSnapshot" | "onDelta" | "onAck" | "onNack" | "onOversize"
  > = {
    onBeforeEpochChange: () => this.beforeEpochChange(),
    onSnapshot: (state: BoardState) => this.snapshot(state),
    onDelta: (delta: Delta) => this.remote(delta.elements, delta.files, !!delta.tx && delta.blocks.length > 0),
    onAck: (ack: Ack) => {
      const ids = this.unacked.get(ack.id) ?? [];
      this.unacked.delete(ack.id);
      // Replay acks describe the original commit. Resume already supplied the newer state.
      if (ack.duplicate) this.revert(ids);
      else this.remote(ack.elements, {});
    },
    onNack: (nack: Nack) => this.rejected(nack.id),
    onOversize: (id) => this.rejected(id),
  };

  private rejected(id: string): void {
    const ids = this.unacked.get(id) ?? [];
    this.unacked.delete(id);
    this.revert(ids);
  }

  /** Starts capturing editor changes into the session. Pending edits (from a durable outbox) show at once. */
  attach(session: BindingSession): void {
    this.session = session;
    for (const tx of session.pending) this.unacked.set(tx.id, idsOf(tx.ops));
    this.baseline = this.read();
    this.unsubscribe = this.editor.onChange(() => this.changed());
    if (session.pending.length) this.apply([]);
  }

  stop(): void {
    this.cancelDiagramPaint();
    this.capture(); // flushes a coalesced capture
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.session = null;
  }

  // The real editor mutates elements in place during a drag. Keep an independent
  // baseline, copying only elements whose version changed since the last capture.
  private read(): Map<string, EditorElement> {
    const current = new Map<string, EditorElement>();
    for (const e of this.editor.getSceneElementsIncludingDeleted()) {
      const old = this.baseline.get(e.id);
      current.set(e.id, old && old.version === e.version && old.versionNonce === e.versionNonce ? old : structuredClone(e));
    }
    return current;
  }

  private changed(): void {
    if (this.applying || !this.session) return;
    try {
      const ms = this.opts.coalesceMs ?? 100;
      if (ms <= 0) this.capture();
      else if (this.timer === null) this.timer = (this.opts.timers ?? realTimers).set(() => this.flush(), ms);
      if (this.held.size) {
        const active = activeIds(this.editor.getAppState());
        if ([...this.held.keys()].some((id) => !active.has(id))) this.apply([]);
      }
    } catch (e) {
      this.opts.onError?.(e);
    }
  }

  /** Flushes any coalesced editor changes into the session immediately (elements mid-gesture still wait). */
  flush(): void {
    try {
      this.capture();
    } catch (e) {
      this.opts.onError?.(e);
    }
  }

  /** Turns editor changes since the baseline into one transaction (elements mid-gesture wait). */
  private capture(epochChanging = false): Map<string, EditorElement> | undefined {
    if (this.timer !== null) {
      (this.opts.timers ?? realTimers).clear(this.timer);
      this.timer = null;
    }
    if (!this.session) return;
    const current = this.read();
    const active = activeIds(this.editor.getAppState());
    const ops: Op[] = [];
    for (const id of new Set([...this.baseline.keys(), ...current.keys()])) {
      if ((!epochChanging && active.has(id)) || this.held.get(id) === true) continue;
      const before = this.baseline.get(id);
      const after = current.get(id);
      if (before === after) continue;
      if (after) this.baseline.set(id, after);
      else this.baseline.delete(id);
      if ((after && !this.types.has(after.type)) || (before && !this.types.has(before.type))) continue;
      ops.push(...this.diff(id, before, after));
    }
    if (epochChanging) {
      // Reconcile these ids when the old gesture ends, without treating its
      // remaining events as edits to the replacement scene.
      for (const id of active) this.held.set(id, true);
    }
    if (ops.length) {
      if (epochChanging) this.transact(ops);
      else this.send(ops);
      return; // A synchronous callback may have changed the editor.
    }
    return current;
  }

  private diff(id: string, before: EditorElement | undefined, after: EditorElement | undefined): Op[] {
    const wasLive = !!before && !before.isDeleted;
    const isLive = !!after && !after.isDeleted;
    if (!isLive) return wasLive ? [{ op: "delete", ids: [id] }] : [];
    const el = after as EditorElement;
    const known = this.shadow.get(id);
    if (!wasLive) {
      if (!known) {
        const element = canonical(el);
        const problems = elementProblems(element);
        if (problems.length) {
          this.opts.onError?.(new Error(`${id} stays local: ${problems.join("; ")}`));
          return [];
        }
        return [{ op: "create", element }];
      }
      const change = changes(known, el);
      const restore: Op[] = known.isDeleted ? [{ op: "restore", ids: [id] }] : [];
      return isEmpty(change) ? restore : [...restore, this.set(id, change)];
    }
    const change = changes(before as EditorElement, el);
    return isEmpty(change) ? [] : [this.set(id, change)];
  }

  private set(id: string, { fields, unset }: SetChange): Op {
    const known = this.shadow.get(id);
    return {
      op: "set",
      id,
      fields,
      ...(unset.length ? { unset } : {}),
      ...(known ? { base: { version: known.version, nonce: known.versionNonce } } : {}),
    };
  }

  /** Sends in capture order; a transaction that uses an image not yet on the engine waits for its upload. */
  private send(ops: Op[]): void {
    const uploads = this.uploadsFor(ops);
    if (!uploads.length && !this.queued.size) {
      this.transact(ops);
      return;
    }
    this.queued.add(ops);
    this.chain = this.chain
      .then(() => Promise.all(uploads))
      .then(
        () => {
          if (this.queued.delete(ops)) this.transact(ops);
        },
        (e) => {
          if (!this.queued.delete(ops)) return;
          // Not sent: the editor must not keep showing what the engine will never have.
          this.opts.onError?.(e);
          this.revert(idsOf(ops));
        },
      );
  }

  private transact(ops: Op[]): void {
    if (!this.session) return;
    try {
      this.unacked.set(this.session.transact(ops), idsOf(ops));
    } catch (e) {
      // Not queued (a full outbox, a read-only board): revert rather than diverge from the engine.
      this.opts.onError?.(e);
      this.revert(idsOf(ops));
    }
  }

  /** Brings `ids` back to the engine's state (with remaining pending edits laid over it); local-only ones go. */
  private revert(ids: readonly string[]): void {
    if (!ids.length) return;
    // Mark orphaned elements before apply captures coalesced edits. A move cannot
    // create its target, but another pending create still owns the local element.
    const pending = overlays(this.session?.pending ?? []);
    for (const id of ids) if (!this.shadow.has(id) && !pending.get(id)?.created) this.held.set(id, true);
    this.apply(ids);
  }

  private uploadsFor(ops: readonly Op[]): Promise<void>[] {
    const files = this.opts.files;
    if (!files) return [];
    const fileInfo = this.fileInfo;
    const out: Promise<void>[] = [];
    for (const op of ops) {
      const fileId =
        op.op === "create" ? op.element.fileId : op.op === "set" ? (op.fields.fileId as unknown) : undefined;
      if (typeof fileId !== "string" || fileInfo.has(fileId)) continue;
      const file = this.editor.getFiles()[fileId];
      if (!file) continue;
      out.push(
        files.upload(file).then(() => {
          fileInfo.set(fileId, { hash: "", mime: file.mimeType, size: 0 });
        }),
      );
    }
    return out;
  }

  private snapshot(state: BoardState): void {
    this.shadow = new Map(state.elements.map((e) => [e.id, e]));
    this.noteFiles(state.files);
    this.apply([...this.shadow.keys()], true);
  }

  private beforeEpochChange(): void {
    // The session is barred from sending until the snapshot is applied. Put
    // even captures awaiting uploads into the old outbox, for recovery only.
    const queued = [...this.queued];
    this.queued.clear();
    this.chain = Promise.resolve();
    for (const ops of queued) this.transact(ops);
    this.capture(true);
    this.unacked.clear();
    this.fileInfo = new Map();
  }

  private cancelDiagramPaint() {
    if (!this.diagramPaint) return;
    (this.opts.timers ?? realTimers).clear(this.diagramPaint.timer);
    this.diagramPaint = undefined;
  }

  private remote(elements: readonly CanonicalElement[], files: Readonly<Record<string, FileInfo>>, diagram = false): void {
    for (const e of elements) this.shadow.set(e.id, e);
    this.noteFiles(files);
    const ids = elements.map(e => e.id);
    // A diagram can change many bound elements. Absorb a following edit into
    // the same paint while always advancing the canonical shadow immediately.
    if (diagram && ids.length && !this.diagramPaint && this.opts.diagramBatchMs) {
      const timer = (this.opts.timers ?? realTimers).set(() => {
        try { this.apply([]); } catch (error) { this.opts.onError?.(error); }
      }, this.opts.diagramBatchMs);
      this.diagramPaint = { ids, timer };
    } else if (!ids.length && !this.held.size && !this.session?.pending.length) this.fetchFiles();
    else this.apply(ids);
  }

  private noteFiles(files: Readonly<Record<string, FileInfo>>): void {
    for (const [id, info] of Object.entries(files)) this.fileInfo.set(id, info);
  }

  /**
   * Brings the editor to the engine's state for `ids` (plus held elements no longer mid-gesture and everything the
   * pending transactions touch), with pending edits laid over it, outside undo. `full` (a snapshot): editor elements
   * the engine does not have and no pending edit explains are deleted; so are rejected local creates.
   */
  private apply(ids: readonly string[], full = false): void {
    if (this.diagramPaint) {
      if (!full) ids = [...this.diagramPaint.ids, ...ids];
      this.cancelDiagramPaint();
    }
    const current = this.capture() ?? this.read();
    const active = activeIds(this.editor.getAppState());
    const pending = overlays(this.session?.pending ?? []);
    if (this.opts.displayUnknown) {
      for (const id of active) {
        const element = this.shadow.get(id) ?? current.get(id);
        if (element && !this.types.has(element.type)) active.delete(id);
      }
    }
    const touched = new Set([...ids, ...pending.keys(), ...this.held.keys()]);
    if (full) for (const id of current.keys()) touched.add(id);
    // Keep the editor's own objects for unchanged elements. The baseline is an
    // independent copy and must never be given back to the mutable editor.
    const next = new Map(this.editor.getSceneElementsIncludingDeleted().map((e) => [e.id, e]));
    const isolated: EditorElement[] = [];
    let repair = full;
    const standalone = (e: EditorElement) =>
      ["rectangle", "ellipse", "diamond"].includes(e.type) &&
      !e.isDeleted &&
      !e.frameId &&
      !(e.boundElements as unknown[] | undefined)?.length &&
      !(e.groupIds as unknown[] | undefined)?.length;
    let changed = false;
    for (const id of touched) {
      const undoLocal = this.held.get(id) === true;
      if (active.has(id)) {
        if (!undoLocal) this.held.set(id, false);
        continue;
      }
      this.held.delete(id);
      const cur = current.get(id);
      const server = this.shadow.get(id);
      if (!this.opts.displayUnknown && ((cur && !this.types.has(cur.type)) || (server && !this.types.has(server.type))))
        continue;
      const overlay = pending.get(id);
      const orphan = undoLocal && !server && !overlay?.created;
      const value = this.merge(server, orphan ? undefined : overlay, cur, full || orphan);
      if (!value || (cur && sameContent(cur, value))) continue;
      if (!standalone(value) || (cur && !standalone(cur))) repair = true;
      isolated.push(value);
      next.set(id, value);
      changed = true;
    }
    if (changed) {
      if (isolated.length !== 1) repair = true;
      // Repair the union of old and new binding components. Include reverse links
      // so a detached label or a deleted target still repairs its former peers.
      if (repair && !full && isolated.length > 1 && this.opts.restore) {
        const affected = new Set(isolated.map((e) => e.id));
        const edges = new Map<string, Set<string>>();
        function link(a: string, b: unknown) {
          if (typeof b !== "string") return;
          if (!edges.has(a)) edges.set(a, new Set());
          if (!edges.has(b)) edges.set(b, new Set());
          edges.get(a)!.add(b);
          edges.get(b)!.add(a);
        }
        for (const e of [...current.values(), ...isolated]) {
          link(e.id, e.containerId);
          link(e.id, e.frameId);
          link(e.id, (e.startBinding as { elementId?: string } | null)?.elementId);
          link(e.id, (e.endBinding as { elementId?: string } | null)?.elementId);
          for (const target of (e.boundElements as { id: string }[] | null) ?? []) link(e.id, target.id);
        }
        // Include the next index after each container so label repair
        // cannot move the label across an omitted neighbour. Include that
        // neighbour's bindings as well, so restore never sees a dangling edge.
        const ordered = orderedForRestore([...next.values()]);
        const positions = new Map(ordered.map((e, i) => [e.id, i]));
        for (const id of affected) {
          for (const other of edges.get(id) ?? []) affected.add(other);
          const e = next.get(id);
          if (!e || e.isDeleted || e.type !== "text" || typeof e.containerId !== "string") continue;
          const position = positions.get(e.containerId);
          if (position === undefined) continue;
          const neighbour = ordered[position + 1];
          if (neighbour) affected.add(neighbour.id);
        }
        if (![...affected].some((id) => active.has(id))) {
          const subset = ordered.filter((e) => affected.has(e.id));
          for (const el of this.restoreScene(subset)) next.set(el.id, el);
          repair = false;
        }
      }
      if (!repair && isolated.length === 1 && this.opts.restore) {
        for (const el of this.opts.restore(isolated)) next.set(el.id, el);
      }
      const elements = orderedForRestore([...next.values()]);
      this.applying = true;
      try {
        this.editor.updateScene({ elements: repair ? this.restoreScene(elements) : elements, captureUpdate: "NEVER" });
      } finally {
        this.applying = false;
      }
      // What was just applied is not a local edit; elements mid-gesture keep their old baseline.
      // Replacement content can have the same clock as its local predecessor.
      for (const el of isolated) this.baseline.delete(el.id);
      for (const [id, el] of this.read()) if (!active.has(id)) this.baseline.set(id, el);
    }
    this.fetchFiles();
  }

  private restoreScene(elements: EditorElement[]) {
    const cleaned = withoutDeletedBindings(
      elements,
      this.opts.displayUnknown ? (element) => this.types.has(element.type) : undefined,
    );
    // Excalidraw's pointer handler appends points to the original object until
    // pen-up. Restoring it during an unrelated ack detaches that live stroke.
    const drawing = this.editor.getAppState().newElement;
    const index = drawing ? cleaned.findIndex((el) => el.id === drawing.id && el.type === "freedraw") : -1;
    if (index < 0 || !this.opts.restore) return this.opts.restore?.(cleaned) ?? cleaned;
    const [stroke] = cleaned.splice(index, 1);
    const restored = [...this.opts.restore(cleaned)];
    restored.splice(index, 0, stroke!);
    return restored;
  }

  private merge(
    server: CanonicalElement | undefined,
    pend: Overlay | undefined,
    cur: EditorElement | undefined,
    full: boolean,
  ): EditorElement | undefined {
    const version = Math.max(cur?.version ?? 0, server?.version ?? 0);
    if (!pend) {
      if (server) return { ...editorElement(server), version };
      if (cur && full && !cur.isDeleted) return { ...cur, isDeleted: true };
      return undefined;
    }
    const base = pend.created ?? server ?? cur;
    if (!base) return undefined;
    const value: Record<string, unknown> = applySet(base === cur ? cur : editorElement(base as CanonicalElement), {
      fields: pend.fields,
      unset: [...pend.removed],
    });
    value.version = Math.max(version, (base as EditorElement).version);
    if (pend.deleted !== undefined) value.isDeleted = pend.deleted;
    return value as EditorElement;
  }

  /** Downloads missing or replaced image bytes. A newer hash can arrive during a download. */
  private fetchFiles(): void {
    const files = this.opts.files;
    if (!files) return;
    const have = this.editor.getFiles();
    for (const el of this.editor.getSceneElementsIncludingDeleted()) {
      const fileId = el.fileId;
      if (el.type !== "image" || el.isDeleted || typeof fileId !== "string") continue;
      const info = this.fileInfo.get(fileId);
      if (!info || this.fetching.has(fileId)) continue;
      if (have[fileId] && (!info.hash || this.downloaded.get(fileId) === info.hash)) continue;
      this.fetching.add(fileId);
      files
        .download(fileId, info)
        .then((file) => {
          if (!file || this.fileInfo.get(fileId)?.hash !== info.hash) return;
          this.editor.addFiles([file]);
          this.downloaded.set(fileId, info.hash);
        })
        .catch((e) => this.opts.onError?.(e))
        .finally(() => {
          this.fetching.delete(fileId);
          if (this.session && this.fileInfo.get(fileId)?.hash !== info.hash) this.fetchFiles();
        });
    }
  }
}

/** Image files over the engine's HTTP routes (GET and POST /b/<board>/files), derived from the session URL. */
export function httpFiles(sessionUrl: string, board: string, fetchImpl: typeof fetch = fetch): FileTransport {
  const url = new URL(sessionUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = url.pathname.replace(/\/v2\/?$/, "");
  const inline = url.searchParams.get("inline");
  const access = inline ? "inline=" + encodeURIComponent(inline) : "";
  url.search = "";
  const base = `${url.href.replace(/\/$/, "")}/b/${encodeURIComponent(board)}/files`;
  return {
    async upload(file) {
      const res = await fetchImpl(access ? base + "?" + access : base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataURL: file.dataURL, fileId: file.id }),
      });
      if (!res.ok) throw new Error(`Upload of ${file.id} failed: ${res.status} ${await res.text()}`);
    },
    async download(fileId, info) {
      const res = await fetchImpl(`${base}/${encodeURIComponent(fileId)}?v=${encodeURIComponent(info.hash)}${access ? "&" + access : ""}`);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return {
        id: fileId,
        mimeType: info.mime,
        dataURL: `data:${info.mime};base64,${btoa(binary)}`,
        created: Date.now(),
      };
    },
  };
}
