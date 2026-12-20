// Per-client server undo (docs/PROTOCOL-v2.md "Server undo", docs/PLATFORM-PROPOSAL.md section 2.3). Herdr keeps no
// local history, so for v2 clients with the `server-undo` cap the engine keeps an undo and a redo stack per board and
// client id, in memory, while the board stays loaded.
//
// Each step is the inverse of one transaction (or of consecutive transactions with the same `undoGroup`), computed
// from the stored state before the transaction applies. Undo applies a step's inverse as a new transaction from that
// client, and the inverse of that transaction becomes the redo step (and the other way round).
//
// Undo only reverts that client's own edits. Before a step applies, its ops are filtered against the current state:
// - a set keeps only the fields this client was the last to set (field clocks name the writer);
// - an element another client has since deleted is skipped;
// - a delete (the undo of a create or restore) always applies, later arrival wins: an element another client has
//   changed since the step is deleted too, with its id reported as a conflict (decision eng-2xt.19.16);
// - a restore (the undo of a delete) only revives a tombstone this client made;
// - a block op applies only while the block is still as the step left it.
// What survives the filter still applies; a step with nothing left is consumed and changes nothing.
import type { BoardRow, FieldClock, FieldClocks, Store } from "../core/store.ts";
import type { Ack, Op } from "../core/tx.ts";
import { applySet, type CanonicalElement, type DiagramBlock, type HistorySkip, setNames } from "../protocol/index.ts";

/** At most this many undo steps per client and board; the oldest is dropped. */
export const UNDO_DEPTH = 100;

/** The inverse of a transaction, computed before it applies: ops in apply order, plus what they touch. */
export interface Inverse {
  readonly ops: readonly Op[];
  readonly elements: ReadonlySet<string>;
  readonly blocks: ReadonlySet<string>;
}

/** One undo or redo step. */
interface Step {
  readonly ops: readonly Op[];
  /** Field clocks of each element the step touched, right after the step first touched it. */
  readonly clocks: ReadonlyMap<string, FieldClocks>;
  /** Each block the step touched, as the step left it (normalised JSON, null when there is none). */
  readonly blocks: ReadonlyMap<string, string | null>;
}

interface Stacks {
  undo: Step[];
  redo: Step[];
  /** The undoGroup of the last transaction, while the next one can still join its step. */
  open: string | undefined;
  /** The latest size refusal, valid only until these stacks or the board change. */
  refused?: HistorySkip & Pick<BoardRow, "epoch" | "rev" | "gcRev">;
}

export type Direction = HistorySkip["direction"];

const blockKey = (b: DiagramBlock | null | undefined): string | null =>
  b ? JSON.stringify({ id: b.id, source: b.source, x: b.x, y: b.y, members: b.members }) : null;

const sameClock = (a: FieldClock | undefined, b: FieldClock | undefined) =>
  !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** The undo state of one board. */
export class BoardUndo {
  private readonly stacks = new Map<string, Stacks>();
  /** The owner of each tombstone observed while this history exists. */
  private readonly lastWriter = new Map<string, string>();

  get empty() {
    return this.stacks.size === 0;
  }

  constructor(
    private readonly store: Store,
    private readonly board: string,
  ) {}

  private of(client: string): Stacks {
    let s = this.stacks.get(client);
    if (!s) {
      s = { undo: [], redo: [], open: undefined };
      this.stacks.set(client, s);
    }
    return s;
  }

  history(client: string): { canUndo: boolean; canRedo: boolean } {
    const s = this.stacks.get(client);
    return { canUndo: !!s?.undo.length, canRedo: !!s?.redo.length };
  }

  /** Every commit on the board, in revision order. */
  observe(ack: Ack): void {
    for (const e of ack.elements) {
      if (e.isDeleted) this.lastWriter.set(e.id, ack.client);
      else this.lastWriter.delete(e.id);
    }
  }

  /** The inverse of `ops` against the stored state, before they apply. Null if the ops cannot be read (invalid). */
  prepare(ops: readonly Op[]): Inverse | null {
    try {
      return this.invert(ops);
    } catch {
      return null;
    }
  }

  private invert(ops: readonly Op[]): Inverse {
    // Later ops in a transaction build on earlier ones, so the walk keeps its own view of what it changed.
    const els = new Map<string, CanonicalElement | null>();
    const el = (id: string) => (els.has(id) ? els.get(id) : (this.store.element(this.board, id)?.element ?? null));
    let blockMap: Map<string, DiagramBlock> | undefined;
    const blocksNow = () => {
      blockMap ??= new Map(this.store.blocks(this.board).map((b) => [b.id, b]));
      return blockMap;
    };
    const steps: Op[][] = [];
    const elements = new Set<string>();
    const blocks = new Set<string>();
    for (const op of ops) {
      switch (op.op) {
        case "create": {
          const id = op.element.id;
          const cur = el(id);
          if (cur && !cur.isDeleted) break; // `exists`: nothing happens
          els.set(id, { ...op.element, isDeleted: false });
          steps.push([{ op: "delete", ids: [id] }]);
          elements.add(id);
          break;
        }
        case "set": {
          const cur = el(op.id);
          if (!cur || cur.isDeleted) break; // `missing` or `gone`
          // The inverse puts back each named field's value, or removes a field that was not there.
          const names = setNames(op);
          const fields = Object.fromEntries(names.filter((f) => cur[f] !== undefined).map((f) => [f, cur[f]]));
          const unset = names.filter((f) => cur[f] === undefined);
          els.set(op.id, applySet(cur, op));
          steps.push([{ op: "set", id: op.id, fields, ...(unset.length ? { unset } : {}) }]);
          elements.add(op.id);
          break;
        }
        case "delete":
        case "restore": {
          const deleting = op.op === "delete";
          const ids: string[] = [];
          for (const id of op.ids) {
            const cur = el(id);
            if (!cur || cur.isDeleted === deleting) continue; // `missing` or `noop`
            els.set(id, { ...cur, isDeleted: deleting });
            ids.push(id);
            elements.add(id);
          }
          if (ids.length) steps.push([{ op: deleting ? "restore" : "delete", ids }]);
          break;
        }
        case "block.put": {
          const map = blocksNow();
          const prev = map.get(op.block.id);
          map.set(op.block.id, op.block);
          steps.push([prev ? { op: "block.put", block: prev } : { op: "block.delete", id: op.block.id }]);
          blocks.add(op.block.id);
          break;
        }
        case "block.delete": {
          const map = blocksNow();
          const prev = map.get(op.id);
          if (!prev) break; // `missing`
          map.delete(op.id);
          steps.push([{ op: "block.put", block: prev }]);
          blocks.add(op.id);
          break;
        }
        case "snapshot.save":
          break; // not undoable
      }
    }
    return { ops: steps.reverse().flat(), elements, blocks };
  }

  /** The step for an inverse whose transaction has committed: what it touched, as the store holds it now. */
  private step(inv: Inverse): Step {
    const clocks = new Map<string, FieldClocks>();
    for (const id of inv.elements) clocks.set(id, this.store.element(this.board, id)?.fieldClocks ?? {});
    const now = new Map(this.store.blocks(this.board).map((b) => [b.id, b]));
    const blocks = new Map<string, string | null>();
    for (const id of inv.blocks) blocks.set(id, blockKey(now.get(id)));
    return { ops: inv.ops, clocks, blocks };
  }

  private push(stack: Step[], step: Step): void {
    stack.push(step);
    if (stack.length > UNDO_DEPTH) stack.splice(0, stack.length - UNDO_DEPTH);
  }

  /** A client's own transaction committed: its inverse becomes an undo step, and the redo stack is cleared. */
  recorded(client: string, inv: Inverse | null, group?: string): void {
    if (!inv?.ops.length) return;
    const s = this.of(client);
    delete s.refused;
    s.redo = [];
    const step = this.step(inv);
    const top = s.undo.at(-1);
    if (group !== undefined && s.open === group && top) {
      s.undo[s.undo.length - 1] = {
        ops: [...step.ops, ...top.ops],
        // Elements keep the clocks from their first touch, so later changes by others still show; blocks the latest.
        clocks: new Map([...step.clocks, ...top.clocks]),
        blocks: new Map([...top.blocks, ...step.blocks]),
      };
    } else this.push(s.undo, step);
    s.open = group;
  }

  /**
   * Reads the client's top undo (or redo) step and returns the ops of it that are still the client's own to revert,
   * with the ids it deletes although another client has changed them since (`conflict`).
   */
  peek(client: string, from: Direction): { ops: Op[]; conflict: string[] } | null {
    const step = this.stacks.get(client)?.[from].at(-1);
    return step ? this.guarded(client, step) : null;
  }

  /** Offer recovery only after an attempted top step was refused for size. */
  refuse(client: string, direction: Direction): HistorySkip | undefined {
    const s = this.stacks.get(client);
    const row = this.store.board(this.board);
    if (!s?.[direction].length || !row || row.archived) return;
    const skip = { direction, guard: crypto.randomUUID() };
    s.refused = { ...skip, epoch: row.epoch, rev: row.rev, gcRev: row.gcRev };
    return skip;
  }

  skip(client: string, direction: Direction, guard: string): boolean {
    const refused = this.stacks.get(client)?.refused;
    if (refused?.guard !== guard || refused.direction !== direction) return false;
    const row = this.store.board(this.board);
    if (!row || row.archived || row.epoch !== refused.epoch || row.rev !== refused.rev || row.gcRev !== refused.gcRev)
      return false;
    this.done(client, direction, null);
    return true;
  }

  /** Consume the step after it succeeds, has no eligible ops, or is explicitly skipped. */
  done(client: string, from: Direction, inv: Inverse | null): void {
    const s = this.stacks.get(client);
    if (!s?.[from].pop()) return;
    delete s.refused;
    s.open = undefined;
    if (inv?.ops.length) this.push(s[from === "undo" ? "redo" : "undo"], this.step(inv));
    if (!s.undo.length && !s.redo.length) this.stacks.delete(client);
  }

  private guarded(client: string, step: Step): { ops: Op[]; conflict: string[] } {
    const stored = (id: string) => this.store.element(this.board, id);
    // Liveness as the ops before this one leave it; ids this walk changed itself.
    const live = new Map<string, boolean>();
    const ours = new Set<string>();
    const alive = (id: string) => live.get(id) ?? (stored(id) ? !stored(id)?.element.isDeleted : false);
    const exists = (id: string) => live.has(id) || !!stored(id);
    // Another client set a field of the element since the step touched it.
    const foreign = (id: string) => {
      const now = stored(id)?.fieldClocks ?? {};
      const then = step.clocks.get(id) ?? {};
      return Object.entries(now).some(([f, c]) => c[2] !== client && !sameClock(c, then[f]));
    };
    let blockMap: Map<string, DiagramBlock> | undefined;
    const blockVerdict = new Map<string, boolean>();
    const blockOk = (id: string) => {
      let ok = blockVerdict.get(id);
      if (ok === undefined) {
        blockMap ??= new Map(this.store.blocks(this.board).map((b) => [b.id, b]));
        ok = blockKey(blockMap.get(id)) === (step.blocks.get(id) ?? null);
        blockVerdict.set(id, ok);
      }
      return ok;
    };
    const out: Op[] = [];
    const conflict: string[] = [];
    for (const op of step.ops) {
      switch (op.op) {
        case "set": {
          if (!alive(op.id)) break;
          const clocks = stored(op.id)?.fieldClocks ?? {};
          const mine = (f: string) => clocks[f]?.[2] === client;
          const fields = Object.fromEntries(Object.entries(op.fields).filter(([f]) => mine(f)));
          const unset = (op.unset ?? []).filter(mine);
          if (Object.keys(fields).length || unset.length)
            out.push({ op: "set", id: op.id, fields, ...(unset.length ? { unset } : {}) });
          break;
        }
        case "delete": {
          const ids = op.ids.filter(alive);
          for (const id of ids) {
            if (!ours.has(id) && foreign(id)) conflict.push(id);
            live.set(id, false);
            ours.add(id);
          }
          if (ids.length) out.push({ op: "delete", ids });
          break;
        }
        case "restore": {
          const ids = op.ids.filter(
            (id) => exists(id) && !alive(id) && (ours.has(id) || this.lastWriter.get(id) === client),
          );
          for (const id of ids) {
            live.set(id, true);
            ours.add(id);
          }
          if (ids.length) out.push({ op: "restore", ids });
          break;
        }
        case "block.put":
          if (blockOk(op.block.id)) out.push(op);
          break;
        case "block.delete":
          if (blockOk(op.id)) out.push(op);
          break;
        case "create":
        case "snapshot.save":
          break; // never in a step
      }
    }
    return { ops: out, conflict };
  }
}
