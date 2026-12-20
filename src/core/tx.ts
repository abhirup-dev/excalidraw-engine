// The core transaction engine (docs/PLATFORM-PROPOSAL.md sections 2.2-2.3): a list of ops is applied to one
// board atomically, gets the next revision, and leaves a tx row behind (audit trail and resend dedupe).
// Pure logic: all state goes through the injected `Store`; time and randomness are injectable.
import { type CanonicalElement, clockOf, type DiagramBlock, elementProblems, isBoardId } from "../protocol/index.ts";
import { type Actor, MAX_OPS, type Op, type OpResult, type OpStatus, opsProblem } from "../protocol/ops.ts";
import { createClock, revive, tombstone, withClock } from "./clock.ts";
import { mergeSet } from "./merge.ts";
import type { FieldClocks, Store, StoredElement } from "./store.ts";

export { type Actor, MAX_OPS, type Op, type OpResult, type OpStatus } from "../protocol/ops.ts";

export interface TxInput {
  /** Client-generated id; a resend with the same (client, id) returns the stored ack. */
  readonly id: string;
  readonly client?: string;
  readonly actor?: Actor;
  readonly ops: readonly Op[];
  /** If set, the board must still be at this revision. */
  readonly ifRev?: number;
}

export interface Ack {
  readonly ok: true;
  readonly board: string;
  readonly epoch: string;
  readonly rev: number;
  readonly tx: string;
  /** Who sent it: the client id ("" when none) and the actor. */
  readonly client: string;
  readonly actor: Actor;
  /** One entry per element an op touched, in op order (delete/restore give one per id). */
  readonly results: readonly OpResult[];
  /** The final state of every element this transaction changed. */
  readonly elements: readonly CanonicalElement[];
  /** Blocks this transaction changed: the block, or null when it was deleted. */
  readonly blocks?: readonly { readonly id: string; readonly block: DiagramBlock | null }[];
  /** True when this is a resend of an already committed transaction; nothing was applied again. */
  readonly noop?: boolean;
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
  /** The history that the caller read before deriving its operations. */
  readonly ifEpoch?: string;
  /** Trusted adapter only: mappings already staged inside the same atomic transaction. */
  readonly stagedFiles?: number;
  readonly hasFile?: (id: string) => boolean;
  /** Return a size refusal for a new receipt while its writes can still be rolled back. */
  readonly sizeProblem?: (ack: Ack) => string | undefined;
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

/** Structural check of the transaction body, before anything touches the store. */
function shapeProblem(tx: TxInput, derivedFiles = false): string | null {
  if (typeof tx?.id !== "string" || !tx.id) return "tx id: expected a non-empty string";
  if (tx.client !== undefined && typeof tx.client !== "string") return "client: expected a string";
  if (tx.ifRev !== undefined && !(Number.isInteger(tx.ifRev) && tx.ifRev >= 0))
    return "ifRev: expected a non-negative integer";
  return derivedFiles && Array.isArray(tx.ops) && !tx.ops.length ? null : opsProblem(tx.ops);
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
  const problem = shapeProblem(tx, options.stagedFiles !== undefined);
  if (problem) return nack(board, txId, "invalid", problem);
  if (tx.ops.length > MAX_OPS) return nack(board, txId, "too_large", `at most ${MAX_OPS} ops per transaction`);
  const client = tx.client ?? "";
  const actor = tx.actor ?? { kind: "unknown" };
  const by = actor.name ? `${actor.kind}:${actor.name}` : actor.kind;

  try {
    return store.atomic((): Ack => {
      const at = now();
      let row = store.board(board);
      if (options.ifEpoch !== undefined && (!row || row.archived || row.epoch !== options.ifEpoch))
        throw new Abort("precondition_failed", "Board history changed. Read a fresh export.", row?.rev);
      if (row?.archived) throw new Abort("not_found", "Board archived");
      if (!row) {
        if (!options.create) throw new Abort("not_found", `board ${board} does not exist`);
        row = store.createBoard(board, {
          now: at,
          ...(options.gcHorizonMs === undefined ? {} : { gcHorizonMs: options.gcHorizonMs }),
        });
      }
      const seen = store.findTx(board, client, tx.id);
      if (seen) {
        // The original ack, replayed (rows written before acks stored their elements replay without them).
        const ack = seen.ack as {
          results?: OpResult[];
          elements?: CanonicalElement[];
          blocks?: { id: string; block: DiagramBlock | null }[];
        };
        return {
          ok: true,
          board,
          epoch: seen.epoch,
          rev: seen.rev,
          tx: tx.id,
          client,
          actor: (seen.actor as Actor | null) ?? actor,
          results: ack.results ?? [],
          elements: ack.elements ?? [],
          ...(ack.blocks?.length ? { blocks: ack.blocks } : {}),
          duplicate: true,
        };
      }
      if (tx.ifRev !== undefined && tx.ifRev !== row.rev)
        throw new Abort("precondition_failed", `board is at rev ${row.rev}, not ${tx.ifRev}`, row.rev);

      let rev = row.rev + 1;
      const changed = new Map<string, CanonicalElement>();
      const blocks = new Map<string, DiagramBlock | null>();
      const results: OpResult[] = [];
      // Reads inside store.atomic see this transaction's own writes, so later ops build on earlier ones.
      const current = (id: string): StoredElement | null => store.element(board, id);
      const write = (element: CanonicalElement, where: string, fieldClocks?: FieldClocks) => {
        const problems = elementProblems(element);
        if (problems.length) throw new Abort("invalid", `${where}: ${problems.join("; ")}`);
        if (options.hasFile && element.type === "image" && !element.isDeleted) {
          const id = (element as { fileId?: unknown }).fileId;
          const before = current(element.id)?.element;
          if (
            typeof id === "string" &&
            id &&
            (before?.isDeleted || (before as { fileId?: unknown } | undefined)?.fileId !== id) &&
            !options.hasFile(id)
          )
            throw new Abort("invalid", "Missing image file " + id + ". Upload the image again before retrying.");
        }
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
              ...(op.unset?.length ? { unset: op.unset } : {}),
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

      if (options.stagedFiles) summary["file.attach"] = options.stagedFiles;
      const noop = !options.stagedFiles && !changed.size && !blocks.size && !summary["snapshot.save"];
      if (noop) rev = row.rev;
      else store.setRev(board, rev, at);
      const ack: Ack = {
        ok: true,
        ...(noop ? { noop: true } : {}),
        board,
        epoch: row.epoch,
        rev,
        tx: tx.id,
        client,
        actor,
        results,
        elements: [...changed.values()],
        ...(blocks.size ? { blocks: [...blocks].map(([id, block]) => ({ id, block })) } : {}),
      };
      const tooLarge = options.sizeProblem?.(ack);
      if (tooLarge) throw new Abort("too_large", tooLarge, row.rev);
      store.recordTx(
        {
          board,
          rev,
          epoch: row.epoch,
          client,
          txId: tx.id,
          actor,
          at,
          summary: { ops: summary, changed: changed.size },
          ack: {
            rev,
            results,
            elements: ack.elements,
            ...(ack.blocks ? { blocks: ack.blocks } : {}),
          },
        },
        noop,
      );
      return ack;
    });
  } catch (e) {
    if (e instanceof Abort) return nack(board, txId, e.code, e.message, e.rev);
    throw e;
  }
}

/**
 * Applies `ops` as consecutive transactions of at most MAX_OPS ops each (ids `tx.id`, then `tx.id-1`, `tx.id-2`, …).
 * With a size check, bisect an oversized chunk after it rolls back and retry in order.
 * Stop at the first refusal that cannot be split. Call inside `store.atomic` and throw on a nack
 * so every chunk commits or none does.
 */
export function applyChunked(
  store: Store,
  board: string,
  tx: Omit<TxInput, "ops">,
  ops: readonly Op[],
  options: TxOptions = {},
): { readonly acks: Ack[]; readonly nack?: Nack } {
  // The guard and staged files belong to the initial revision only.
  const { ifRev, ...later } = tx;
  const { stagedFiles, ...laterOptions } = options;
  const acks: Ack[] = [];
  const apply = (chunk: readonly Op[]): Nack | undefined => {
    const n = acks.length;
    const out = applyTx(
      store,
      board,
      { ...(n ? later : tx), id: n ? `${tx.id}-${n}` : tx.id, ops: chunk },
      n ? laterOptions : options,
    );
    if (out.ok) {
      acks.push(out);
      return;
    }
    if (out.code !== "too_large" || !options.sizeProblem) return out;
    if (chunk.length > 1) {
      const middle = Math.floor(chunk.length / 2);
      return apply(chunk.slice(0, middle)) ?? apply(chunk.slice(middle));
    }
    const op = chunk[0];
    if ((op?.op === "delete" || op?.op === "restore") && op.ids.length > 1) {
      const middle = Math.floor(op.ids.length / 2);
      return apply([{ ...op, ids: op.ids.slice(0, middle) }]) ?? apply([{ ...op, ids: op.ids.slice(middle) }]);
    }
    return out;
  };
  for (let i = 0; i < ops.length; i += MAX_OPS) {
    const refused = apply(ops.slice(i, i + MAX_OPS));
    if (refused) return { acks, nack: refused };
  }
  return { acks };
}
