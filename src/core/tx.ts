// The core transaction engine (docs/PLATFORM-PROPOSAL.md sections 2.2-2.3): a list of ops is applied to one
// board atomically, gets the next revision, and leaves a tx row behind (audit trail and resend dedupe).
// Pure logic: all state goes through the injected `Store`; time and randomness are injectable.
import {
  blockProblems,
  type CanonicalElement,
  type Clock,
  clockOf,
  type DiagramBlock,
  elementProblems,
  isBlockId,
  isBoardId,
  SERVER_FIELDS,
} from "../protocol/index.ts";
import { createClock, revive, tombstone, withClock } from "./clock.ts";
import { mergeSet } from "./merge.ts";
import type { FieldClocks, Store, StoredElement } from "./store.ts";

/** Upper bound on ops per transaction (section 2.3 limits). */
export const MAX_OPS = 2000;

export type Op =
  /** A complete element. Fails with `exists` if the id is live. */
  | { readonly op: "create"; readonly element: CanonicalElement }
  /** Field changes on a live element. `base` is the clock the client edited; `clock` the one it assigned. */
  | {
      readonly op: "set";
      readonly id: string;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly base?: Clock;
      readonly clock?: Clock;
    }
  /** Tombstones. Deleting a tombstone is a no-op. */
  | { readonly op: "delete"; readonly ids: readonly string[] }
  /** Brings tombstones back. */
  | { readonly op: "restore"; readonly ids: readonly string[] }
  /** Creates or replaces a diagram block (source, position, member ids); its elements change in the same tx. */
  | { readonly op: "block.put"; readonly block: DiagramBlock }
  /** Removes a diagram block (its elements are deleted, or detached, by other ops in the same tx). */
  | { readonly op: "block.delete"; readonly id: string }
  /** Saves (or replaces) a named snapshot of the board as it stands after the ops before it. */
  | { readonly op: "snapshot.save"; readonly name: string };

export interface Actor {
  readonly kind: string;
  readonly name?: string;
}

export interface TxInput {
  /** Client-generated id; a resend with the same (client, id) returns the stored ack. */
  readonly id: string;
  readonly client?: string;
  readonly actor?: Actor;
  readonly ops: readonly Op[];
  /** If set, the board must still be at this revision. */
  readonly ifRev?: number;
}

/**
 * Per-op outcome. `ok`: applied as sent. `rebased`: applied with a server-assigned clock. `noop`: nothing to do.
 * `exists`: create of a live id. `gone`: set on a tombstone. `missing`: no such element.
 */
export type OpStatus = "ok" | "rebased" | "noop" | "exists" | "gone" | "missing";
export interface OpResult {
  readonly status: OpStatus;
  readonly id: string;
  /** For a set: named fields another client had changed since the set's base; this set overwrote them. */
  readonly overwrote?: readonly string[];
}

export interface Ack {
  readonly ok: true;
  readonly board: string;
  readonly epoch: string;
  readonly rev: number;
  readonly tx: string;
  /** One entry per element an op touched, in op order (delete/restore give one per id). */
  readonly results: readonly OpResult[];
  /** The final state of every element this transaction changed. */
  readonly elements: readonly CanonicalElement[];
  /** Blocks this transaction changed: the block, or null when it was deleted. */
  readonly blocks?: readonly { readonly id: string; readonly block: DiagramBlock | null }[];
  /** True when this is a resend of an already committed transaction; nothing was applied again. */
  readonly duplicate?: boolean;
}

export type NackCode = "invalid" | "precondition_failed" | "not_found" | "too_large";
export interface Nack {
  readonly ok: false;
  readonly board: string;
  readonly tx: string;
  readonly code: NackCode;
  readonly message: string;
  readonly retryable: boolean;
  /** The board's current revision, when known. */
  readonly rev?: number;
}

export type TxOutcome = Ack | Nack;

export interface TxOptions {
  readonly now?: () => number;
  readonly random?: () => number;
  /** Create the board on first write instead of answering `not_found`. */
  readonly create?: boolean;
  /** Tombstone horizon for a board this call creates (default GC_HORIZON_MS, 30 days). */
  readonly gcHorizonMs?: number;
}

/** Thrown inside the store transaction to abort it; turned into a nack outside. */
class Abort extends Error {
  constructor(
    readonly code: NackCode,
    message: string,
    readonly rev?: number,
  ) {
    super(message);
  }
}

/** Fields a `set` may not touch: identity, the clock and tombstone state (they have their own ops). */
const PROTECTED = new Set(["id", "type", "version", "versionNonce", "isDeleted", ...SERVER_FIELDS]);

const isClock = (c: unknown): c is Clock =>
  !!c &&
  typeof c === "object" &&
  Number.isInteger((c as Clock).version) &&
  (c as Clock).version >= 0 &&
  Number.isInteger((c as Clock).nonce);

const isIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id.length > 0);

/** Structural check of the transaction body, before anything touches the store. */
function shapeProblem(tx: TxInput): string | null {
  if (typeof tx?.id !== "string" || !tx.id) return "tx id: expected a non-empty string";
  if (tx.client !== undefined && typeof tx.client !== "string") return "client: expected a string";
  if (tx.ifRev !== undefined && !(Number.isInteger(tx.ifRev) && tx.ifRev >= 0))
    return "ifRev: expected a non-negative integer";
  if (!Array.isArray(tx.ops) || tx.ops.length === 0) return "ops: expected a non-empty array";
  for (const [i, op] of tx.ops.entries()) {
    const at = `ops[${i}]`;
    switch (op?.op) {
      case "create": {
        const problems = elementProblems(op.element);
        if (problems.length) return `${at} create: ${problems.join("; ")}`;
        break;
      }
      case "set": {
        if (typeof op.id !== "string" || !op.id) return `${at} set: id expected`;
        if (!op.fields || typeof op.fields !== "object" || Array.isArray(op.fields))
          return `${at} set: fields expected an object`;
        const bad = Object.keys(op.fields).filter((k) => PROTECTED.has(k));
        if (bad.length) return `${at} set: cannot set ${bad.join(", ")}`;
        if (op.base !== undefined && !isClock(op.base)) return `${at} set: base is not a clock`;
        if (op.clock !== undefined && !isClock(op.clock)) return `${at} set: clock is not a clock`;
        break;
      }
      case "delete":
      case "restore":
        if (!isIds(op.ids)) return `${at} ${op.op}: ids expected a non-empty list of strings`;
        break;
      case "block.put": {
        const problems = blockProblems(op.block);
        if (problems.length) return `${at} block.put: ${problems.join("; ")}`;
        break;
      }
      case "block.delete":
        if (!isBlockId(op.id)) return `${at} block.delete: id is not a block id`;
        break;
      case "snapshot.save":
        if (typeof op.name !== "string" || !op.name || op.name.length > 200)
          return `${at} snapshot.save: name expected (up to 200 characters)`;
        break;
      default:
        return `${at}: unknown op ${JSON.stringify((op as { op?: unknown })?.op)}`;
    }
  }
  return null;
}

const nack = (board: string, tx: string, code: NackCode, message: string, rev?: number): Nack => ({
  ok: false,
  board,
  tx,
  code,
  message,
  retryable: false,
  ...(rev === undefined ? {} : { rev }),
});

/**
 * Applies `tx` to `board`. Either every op's effect is committed under one new revision with a tx row, or
 * nothing changes and a nack comes back. Per-op outcomes like `exists` or `gone` don't abort the transaction;
 * an invalid op or an invalid resulting element does.
 */
export function applyTx(store: Store, board: string, tx: TxInput, options: TxOptions = {}): TxOutcome {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const txId = typeof tx?.id === "string" ? tx.id : "";
  if (!isBoardId(board)) return nack(board, txId, "invalid", `board id ${JSON.stringify(board)} is not valid`);
  const problem = shapeProblem(tx);
  if (problem) return nack(board, txId, "invalid", problem);
  if (tx.ops.length > MAX_OPS) return nack(board, txId, "too_large", `at most ${MAX_OPS} ops per transaction`);
  const client = tx.client ?? "";
  const actor = tx.actor ?? { kind: "unknown" };
  const by = actor.name ? `${actor.kind}:${actor.name}` : actor.kind;

  try {
    return store.atomic((): Ack => {
      const at = now();
      let row = store.board(board);
      if (!row) {
        if (!options.create) throw new Abort("not_found", `board ${board} does not exist`);
        row = store.createBoard(board, {
          now: at,
          ...(options.gcHorizonMs === undefined ? {} : { gcHorizonMs: options.gcHorizonMs }),
        });
      }
      const seen = store.findTx(board, client, tx.id);
      if (seen) {
        const ack = seen.ack as { results?: OpResult[] };
        return {
          ok: true,
          board,
          epoch: seen.epoch,
          rev: seen.rev,
          tx: tx.id,
          results: ack.results ?? [],
          elements: [],
          duplicate: true,
        };
      }
      if (tx.ifRev !== undefined && tx.ifRev !== row.rev)
        throw new Abort("precondition_failed", `board is at rev ${row.rev}, not ${tx.ifRev}`, row.rev);

      const rev = row.rev + 1;
      const changed = new Map<string, CanonicalElement>();
      const blocks = new Map<string, DiagramBlock | null>();
      const results: OpResult[] = [];
      // Reads inside store.atomic see this transaction's own writes, so later ops build on earlier ones.
      const current = (id: string): StoredElement | null => store.element(board, id);
      const write = (element: CanonicalElement, where: string, fieldClocks?: FieldClocks) => {
        const problems = elementProblems(element);
        if (problems.length) throw new Abort("invalid", `${where}: ${problems.join("; ")}`);
        store.putElement(board, element, { rev, by, now: at, ...(fieldClocks ? { fieldClocks } : {}) });
        changed.set(element.id, element);
      };
      const summary: Record<string, number> = {};

      for (const [i, op] of tx.ops.entries()) {
        const where = `ops[${i}] ${op.op}`;
        summary[op.op] = (summary[op.op] ?? 0) + 1;
        switch (op.op) {
          case "create": {
            const stored = current(op.element.id);
            if (stored && !stored.element.isDeleted) {
              results.push({ status: "exists", id: op.element.id });
              break;
            }
            const { clock, status } = createClock(
              clockOf(op.element),
              stored ? clockOf(stored.element) : undefined,
              random,
            );
            const element = withClock({ ...op.element, isDeleted: false }, clock);
            write(element, where);
            results.push({ status, id: element.id });
            break;
          }
          case "set": {
            const stored = current(op.id);
            if (!stored) {
              results.push({ status: "missing", id: op.id });
              break;
            }
            if (stored.element.isDeleted) {
              results.push({ status: "gone", id: op.id });
              break;
            }
            const merged = mergeSet(stored, {
              fields: op.fields,
              client,
              now: at,
              random,
              ...(op.base ? { base: op.base } : {}),
              ...(op.clock ? { clock: op.clock } : {}),
            });
            write(merged.element, where, merged.fieldClocks);
            results.push(
              merged.overwrote.length
                ? { status: merged.status, id: op.id, overwrote: merged.overwrote }
                : { status: merged.status, id: op.id },
            );
            break;
          }
          case "block.put": {
            const block: DiagramBlock = {
              id: op.block.id,
              source: op.block.source,
              x: op.block.x,
              y: op.block.y,
              members: [...op.block.members],
            };
            store.putBlock(board, block, rev);
            blocks.set(block.id, block);
            results.push({ status: "ok", id: block.id });
            break;
          }
          case "block.delete": {
            const done = store.deleteBlock(board, op.id, rev);
            if (done) blocks.set(op.id, null);
            results.push({ status: done ? "ok" : "missing", id: op.id });
            break;
          }
          case "snapshot.save": {
            store.putSnapshot(board, {
              name: op.name,
              rev,
              createdAt: at,
              elements: store.elements(board).map((s) => s.element),
              blocks: store.blocks(board),
            });
            results.push({ status: "ok", id: op.name });
            break;
          }
          case "delete":
          case "restore": {
            const deleting = op.op === "delete";
            for (const id of op.ids) {
              const stored = current(id);
              if (!stored) {
                results.push({ status: "missing", id });
                continue;
              }
              if (stored.element.isDeleted === deleting) {
                results.push({ status: "noop", id });
                continue;
              }
              write((deleting ? tombstone : revive)(stored.element, at, random), where, stored.fieldClocks);
              results.push({ status: "ok", id });
            }
            break;
          }
        }
      }

      store.setRev(board, rev, at);
      store.recordTx({
        board,
        rev,
        epoch: row.epoch,
        client,
        txId: tx.id,
        actor,
        at,
        summary: { ops: summary, changed: changed.size },
        ack: { rev, results },
      });
      return {
        ok: true,
        board,
        epoch: row.epoch,
        rev,
        tx: tx.id,
        results,
        elements: [...changed.values()],
        ...(blocks.size ? { blocks: [...blocks].map(([id, block]) => ({ id, block })) } : {}),
      };
    });
  } catch (e) {
    if (e instanceof Abort) return nack(board, txId, e.code, e.message, e.rev);
    throw e;
  }
}
