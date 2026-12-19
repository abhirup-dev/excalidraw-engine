// Ops: the changes a transaction carries (docs/PLATFORM-PROPOSAL.md section 2.3, docs/PROTOCOL-v2.md). Shared by the
// engine (src/core/tx.ts applies them) and clients (which build and validate them before sending).
import { blockProblems, type DiagramBlock, isBlockId } from "./blocks.ts";
import { type CanonicalElement, type Clock, elementProblems, SERVER_FIELDS } from "./elements.ts";

/** Upper bound on ops per transaction. */
export const MAX_OPS = 2000;
export const MAX_REVIEW = 500_000;

export type Op =
  /** A complete element. Fails with `exists` if the id is live. */
  | { readonly op: "create"; readonly element: CanonicalElement }
  /**
   * Field changes on a live element: `fields` replaces values, `unset` removes fields (JSON has no way to send a
   * removal as a value, and null is a real value for many fields). `base` is the clock the client edited; `clock`
   * the one it assigned.
   */
  | {
      readonly op: "set";
      readonly id: string;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly unset?: readonly string[];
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

export type OpName = Op["op"];
export const OP_NAMES: readonly OpName[] = [
  "create",
  "set",
  "delete",
  "restore",
  "block.put",
  "block.delete",
  "snapshot.save",
];

/**
 * Per-op outcome. `ok`: applied as sent. `rebased`: applied with a server-assigned clock. `noop`: nothing to do.
 * `exists`: create of a live id. `gone`: set on a tombstone. `missing`: no such element.
 */
export type OpStatus = "ok" | "rebased" | "noop" | "exists" | "gone" | "missing";
export const OP_STATUSES: readonly OpStatus[] = ["ok", "rebased", "noop", "exists", "gone", "missing"];

export interface OpResult {
  readonly status: OpStatus;
  readonly id: string;
  /** For a set: named fields another client had changed since the set's base; this set overwrote them. */
  readonly overwrote?: readonly string[];
}

/** Who made a transaction: `kind` is e.g. human, agent, engine or import. */
export interface Actor {
  readonly tailscale?: string;
  readonly kind: string;
  readonly name?: string;
}

/** Who makes a transaction: the client id it is deduplicated and undone under, and the actor shown for it. */
export interface Author {
  readonly client: string;
  readonly actor: Actor;
}

/** Fields a `set` may not touch: identity, the clock and tombstone state (they have their own ops). */
export const PROTECTED_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "type",
  "version",
  "versionNonce",
  "isDeleted",
  ...SERVER_FIELDS,
]);

export const isClock = (c: unknown): c is Clock =>
  !!c &&
  typeof c === "object" &&
  Number.isInteger((c as Clock).version) &&
  (c as Clock).version >= 0 &&
  Number.isInteger((c as Clock).nonce);

const isIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string" && id.length > 0);

/** The first problem with one op (null when it is valid). `at` prefixes the message, e.g. `ops[3]`. */
export function opProblem(op: unknown, at = "op"): string | null {
  const o = op as Record<string, unknown> | null;
  switch (o?.op) {
    case "create": {
      const problems = elementProblems(o.element);
      return problems.length ? `${at} create: ${problems.join("; ")}` : null;
    }
    case "set": {
      if (typeof o.id !== "string" || !o.id) return `${at} set: id expected`;
      if (!o.fields || typeof o.fields !== "object" || Array.isArray(o.fields))
        return `${at} set: fields expected an object`;
      const bad = Object.keys(o.fields).filter((k) => PROTECTED_FIELDS.has(k));
      if (bad.length) return `${at} set: cannot set ${bad.join(", ")}`;
      const undef = Object.entries(o.fields).filter(([, v]) => v === undefined);
      if (undef.length) return `${at} set: ${undef.map(([k]) => k).join(", ")} undefined (remove fields with unset)`;
      if (o.unset !== undefined) {
        if (!Array.isArray(o.unset) || !o.unset.every((k) => typeof k === "string" && k.length > 0))
          return `${at} set: unset expected a list of field names`;
        const locked = o.unset.filter((k: string) => PROTECTED_FIELDS.has(k));
        if (locked.length) return `${at} set: cannot unset ${locked.join(", ")}`;
        const both = o.unset.filter((k: string) => Object.hasOwn(o.fields as object, k));
        if (both.length) return `${at} set: ${both.join(", ")} both set and unset`;
      }
      if (o.base !== undefined && !isClock(o.base)) return `${at} set: base is not a clock`;
      if (o.clock !== undefined && !isClock(o.clock)) return `${at} set: clock is not a clock`;
      return null;
    }
    case "delete":
    case "restore":
      return isIds(o.ids) ? null : `${at} ${o.op}: ids expected a non-empty list of strings`;
    case "block.put": {
      const problems = blockProblems(o.block);
      return problems.length ? `${at} block.put: ${problems.join("; ")}` : null;
    }
    case "block.delete":
      return isBlockId(o.id) ? null : `${at} block.delete: id is not a block id`;
    case "snapshot.save":
      return typeof o.name === "string" && o.name && o.name.length <= 200
        ? null
        : `${at} snapshot.save: name expected (up to 200 characters)`;
    default:
      return `${at}: unknown op ${JSON.stringify(o?.op)}`;
  }
}

/** The first problem with an op list (null when valid). Over MAX_OPS is reported separately by `tooManyOps`. */
export function opsProblem(ops: unknown): string | null {
  if (!Array.isArray(ops) || ops.length === 0) return "ops: expected a non-empty array";
  for (const [i, op] of ops.entries()) {
    const problem = opProblem(op, `ops[${i}]`);
    if (problem) return problem;
  }
  return null;
}

/** The fields a set names: the ones it sets and the ones it removes. */
export const setNames = (op: { readonly fields: object; readonly unset?: readonly string[] }): string[] => [
  ...Object.keys(op.fields),
  ...(op.unset ?? []),
];

/** An element after a set: named fields replaced, `unset` fields removed. */
export function applySet<T extends object>(
  el: T,
  op: { readonly fields: Readonly<Record<string, unknown>>; readonly unset?: readonly string[] },
): T {
  const out: Record<string, unknown> = { ...el, ...op.fields };
  for (const k of op.unset ?? []) delete out[k];
  return out as T;
}

export const tooManyOps = (ops: readonly unknown[]): boolean => ops.length > MAX_OPS;
