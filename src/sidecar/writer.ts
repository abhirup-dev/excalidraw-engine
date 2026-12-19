// Applies the mod's op batches to a board and keeps undo history. Inverses are computed from
// the RAW server elements (which may be agent shorthand), not from the converted ones the mod sees, so undo
// restores exactly what was there. Pure apart from the injected REST client, so it is unit-tested.

import type { BoardChange } from "../board/store.ts";
import type { ElementFields, Op } from "../canvas/protocol.ts";
import type { Author } from "../protocol/index.ts";
import type { RawElement } from "./seeds.ts";

/** The board's element API. create/update resolve to the stored element. */
export interface Rest {
  create(element: ElementFields): Promise<RawElement>;
  update(id: string, fields: ElementFields, editorRoutes?: ReadonlySet<string>): Promise<RawElement>;
  remove(id: string): Promise<void>;
}

/** What the writer reads: the raw elements, and converted elements (for generated ids such as labels). */
export interface Source {
  /** The raw elements. The writer records its own writes in it at once (the next op's inverse must see this
   * one even if the store behind `Rest` is remote and lags). */
  raw(): Map<string, RawElement>;
  prepared(id: string): Readonly<Record<string, unknown>> | undefined;
}

interface OpStep {
  readonly forward: readonly Op[];
  readonly inverse: readonly Op[];
}

type Step = OpStep | BoardChange;

const LIMIT = 200;

/** Runs a change of the board model and commits it (Live.write); resolves once committed, rejects if not. */
export type Exec = <T>(job: () => Promise<T>, who: Author) => Promise<T>;

/** Who changes a board when no one is named: the engine itself. */
export const ENGINE: Author = { client: "engine", actor: { kind: "engine" } };

export class Writer {
  private readonly undoStack: Step[] = [];
  private readonly redoStack: Step[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly rest: Rest,
    private readonly src: Source,
    private readonly onHistory: (canUndo: boolean, canRedo: boolean) => void = () => {},
    private readonly exec: Exec = (job) => job(),
  ) {}

  /** Applies one batch (one undo step), committed before the next. A failed commit records nothing. */
  apply(ops: readonly Op[], recordHistory = true, who: Author = ENGINE): Promise<void> {
    return this.enqueue(async () => {
      const step = await this.exec(() => this.run(ops), who);
      if (recordHistory && step.forward.length) this.record(step);
    });
  }

  applyChange(job: () => Promise<BoardChange | undefined>, who: Author = ENGINE): Promise<void> {
    return this.enqueue(async () => {
      const change = await this.exec(job, who);
      if (change) this.record(change);
    });
  }

  reset<T>(job: () => T, who: Author = ENGINE): Promise<T> {
    let result: T;
    return this.enqueue(async () => {
      result = await this.exec(async () => job(), who);
      this.undoStack.length = 0;
      this.redoStack.length = 0;
    }).then(() => result);
  }

  private record(step: Step): void {
    this.undoStack.push(step);
    if (this.undoStack.length > LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo(who: Author = ENGINE): Promise<void> {
    return this.enqueue(async () => {
      const step = this.undoStack.pop();
      if (!step) return;
      try {
        if ("undo" in step) {
          await this.exec(async () => step.undo(), who);
          this.redoStack.push(step);
          return;
        }
        const back = await this.exec(() => this.run(step.inverse), who);
        this.redoStack.push({ forward: step.forward, inverse: back.forward.length ? back.inverse : step.inverse });
      } catch (e) {
        this.undoStack.push(step);
        throw e;
      }
    });
  }

  redo(who: Author = ENGINE): Promise<void> {
    return this.enqueue(async () => {
      const step = this.redoStack.pop();
      if (!step) return;
      try {
        if ("redo" in step) {
          await this.exec(async () => step.redo(), who);
          this.undoStack.push(step);
        } else this.undoStack.push(await this.exec(() => this.run(step.forward), who));
      } catch (e) {
        this.redoStack.push(step);
        throw e;
      }
    });
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(job, job).then(() => this.onHistory(this.canUndo, this.canRedo));
    return this.queue;
  }

  /** Runs ops, returning what was actually done and its inverse (newest-first, so undo replays backwards). */
  private async run(ops: readonly Op[]): Promise<OpStep> {
    const forward: Op[] = [];
    const inverse: Op[] = [];
    const raw = this.src.raw();
    const editorRoutes = new Set(
      ops.flatMap((op) => {
        if (op.op !== "update" || !Object.keys(op.fields).some((key) => ROUTE_FIELDS.has(key))) return [];
        const type = raw.get(op.id)?.type;
        return type === "arrow" || type === "line" ? [op.id] : [];
      }),
    );
    for (const op of ops) {
      const done = await this.one(op, editorRoutes);
      if (!done) continue;
      forward.push(done.op);
      inverse.unshift(...done.inverse);
    }
    return { forward, inverse };
  }

  private one(op: Op, editorRoutes: ReadonlySet<string>): Promise<Done | null> {
    switch (op.op) {
      case "create":
        return this.create(op);
      case "remove":
        return this.remove(op);
      case "update":
        return this.update(op, editorRoutes);
      case "label":
        return this.label(op);
    }
  }

  private async create(op: Extract<Op, { op: "create" }>): Promise<Done> {
    this.src.raw().set(op.element.id, await this.rest.create(op.element));
    return { op, inverse: [{ op: "remove", ids: [op.element.id] }] };
  }

  private async remove(op: Extract<Op, { op: "remove" }>): Promise<Done | null> {
    const raw = this.src.raw();
    // Generated ids (a shorthand container's label) are not on the server: they go with their container.
    const snapshots = op.ids.flatMap((id) => raw.get(id) ?? []);
    if (!snapshots.length) return null;
    for (const { id } of snapshots) {
      await this.rest.remove(id);
      raw.delete(id);
    }
    return {
      op: { op: "remove", ids: snapshots.map((e) => e.id) },
      inverse: snapshots.map((element): Op => ({ op: "create", element: restorable(element) })),
    };
  }

  private async update(op: Extract<Op, { op: "update" }>, editorRoutes: ReadonlySet<string>): Promise<Done | null> {
    const raw = this.src.raw();
    const el = raw.get(op.id);
    const converted = this.src.prepared(op.id);
    if (!el) {
      // A generated label: only its text can change, through its container.
      const text = op.fields.text;
      const containerId = converted?.containerId;
      return typeof text === "string" && typeof containerId === "string"
        ? this.label({ op: "label", containerId, text })
        : null;
    }
    const prev: Record<string, unknown> = {};
    for (const k of Object.keys(op.fields)) {
      if (BINDINGS.has(k)) {
        prev[k] = el[k] ?? null;
        continue;
      }
      // shortcut: a key the raw element lacks restores to its converted value; a truly absent key can't be
      // unset through the server's merge-PUT, so it stays (rare: editor keys always have converted values).
      const v = el[k] ?? converted?.[k];
      if (v !== undefined) prev[k] = v;
    }
    raw.set(op.id, await this.rest.update(op.id, op.fields, editorRoutes));
    return { op, inverse: [{ op: "update", id: op.id, fields: prev }] };
  }

  private async label(op: Extract<Op, { op: "label" }>): Promise<Done | null> {
    const raw = this.src.raw();
    const bound = [...raw.values()].find((e) => e.type === "text" && e.containerId === op.containerId);
    const container = raw.get(op.containerId);
    const target = bound ?? container;
    if (!target) return null;
    const old = bound ? bound.text : (container?.label as { text?: unknown } | undefined)?.text;
    const fields = bound
      ? { text: op.text, originalText: op.text }
      : { label: { ...(container?.label as object | undefined), text: op.text } };
    raw.set(target.id, await this.rest.update(target.id, fields));
    return { op, inverse: [{ op: "label", containerId: op.containerId, text: typeof old === "string" ? old : "" }] };
  }
}

// If an editor sends a route alongside a moved shape, avoid rerouting it between the batch's ops.
const ROUTE_FIELDS = new Set(["x", "y", "width", "height", "points", "startBinding", "endBinding", "fixedSegments"]);
const BINDINGS = new Set(["start", "end", "startBinding", "endBinding"]);

interface Done {
  readonly op: Op;
  readonly inverse: Op[];
}

/** A raw element as a create body: server bookkeeping dropped, identity (id, seed, index) kept. */
function restorable(e: RawElement): ElementFields & { id: string; type: string } {
  const { createdAt: _c, updatedAt: _u, syncedAt: _s, syncTimestamp: _t, ...rest } = e as RawElement & { type: string };
  return rest;
}
