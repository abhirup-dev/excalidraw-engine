// Field-level merge for `set` (docs/PLATFORM-PROPOSAL.md section 2.3, decision D8).
// The server applies transactions in arrival order and that order is final: a later set wins field by field, and
// fields a set didn't name are never touched. When a set names a field that another client changed after the
// clock the set was based on, the set still wins but its result lists that field under `overwrote`.
import { applySet, type CanonicalElement, type Clock, clockOf, sameClock } from "../protocol/index.ts";
import { editorClock, withClock } from "./clock.ts";
import type { FieldClock, FieldClocks, StoredElement } from "./store.ts";

export interface SetInput {
  readonly fields: Readonly<Record<string, unknown>>;
  /** Fields the set removes. */
  readonly unset?: readonly string[];
  readonly base?: Clock;
  readonly clock?: Clock;
  /** The writing client; a client never conflicts with its own earlier writes. */
  readonly client: string;
  readonly now: number;
  readonly random?: () => number;
}

export interface SetOutcome {
  readonly element: CanonicalElement;
  readonly fieldClocks: FieldClocks;
  readonly status: "ok" | "rebased";
  /** Named fields another client changed since `base`, now overwritten with a different value. */
  readonly overwrote: readonly string[];
}

/** Whether the change recorded in `c` is part of the history the writer saw at `base`. */
const seenAt = (c: FieldClock, base: Clock): boolean =>
  c[0] < base.version || (c[0] === base.version && c[1] === base.nonce);

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Applies a set to a live stored element. Pure. */
export function mergeSet(stored: StoredElement, input: SetInput): SetOutcome {
  const was = clockOf(stored.element);
  const { clock, status } = editorClock(was, input.base, input.clock, input.random);
  const named = [...Object.keys(input.fields), ...(input.unset ?? [])];
  const base = input.base;
  // Without a base (agents) there is nothing to compare against: later arrival wins silently.
  const overwrote =
    base && !sameClock(base, was)
      ? named.filter((f) => {
          const c = stored.fieldClocks[f];
          return (
            c !== undefined && c[2] !== input.client && !seenAt(c, base) && !same(stored.element[f], input.fields[f])
          );
        })
      : [];
  const fieldClocks: Record<string, FieldClock> = { ...stored.fieldClocks };
  for (const f of named) fieldClocks[f] = [clock.version, clock.nonce, input.client];
  const element = withClock(applySet({ ...stored.element, updated: input.now }, input), clock);
  return { element, fieldClocks, status, overwrote };
}
