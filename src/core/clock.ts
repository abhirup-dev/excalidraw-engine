// Clock and tombstone rules (docs/PLATFORM-PROPOSAL.md section 2.2). Every change moves `version` up by at least
// one and picks a new `versionNonce`; that is what upstream collaboration and our resume logic rely on.
//
// - Editor changes carry their own clock. It is kept only when the editor edited exactly what is stored (`base`
//   equals the stored clock) and its clock is strictly newer; otherwise the engine assigns one above both.
// - Engine changes (agent input, deletes, restores, derived updates) always get a fresh engine-assigned clock.
// - Delete is a tombstone: `isDeleted: true` with a bumped clock and the latest content kept, so restore works.
import { type CanonicalElement, type Clock, bumpClock, clockOf, sameClock, supersedes } from "../protocol/index.ts";

export type ClockStatus = "ok" | "rebased";

/** True when `next` is a legal successor of `current`: the version strictly increases. */
export const advances = (next: Clock, current: Clock): boolean => next.version > current.version;

/**
 * The clock for an editor's change to an element stored at `stored`. `base` is the clock the editor edited,
 * `sent` the clock it assigned. Fast path (`ok`): base matches and `sent` advances. Otherwise `rebased`.
 */
export function editorClock(
  stored: Clock,
  base: Clock | undefined,
  sent: Clock | undefined,
  random?: () => number,
): { clock: Clock; status: ClockStatus } {
  if (base && sent && sameClock(base, stored) && advances(sent, stored)) return { clock: sent, status: "ok" };
  return { clock: bumpClock(stored, sent, random), status: "rebased" };
}

/** The clock for a change the engine makes itself: above the stored clock (and `floor`, if any), new nonce. */
export const engineClock = (stored: Clock, floor?: Clock, random?: () => number): Clock =>
  bumpClock(stored, floor, random);

/**
 * The clock for an editor's `create`. A brand-new id keeps the editor's clock. Re-creating over a tombstone must
 * still advance past the tombstone, or peers holding the tombstone would ignore the new element.
 */
export function createClock(
  sent: Clock,
  tombstone: Clock | undefined,
  random?: () => number,
): { clock: Clock; status: ClockStatus } {
  if (!tombstone || advances(sent, tombstone)) return { clock: sent, status: "ok" };
  return { clock: bumpClock(tombstone, sent, random), status: "rebased" };
}

export const withClock = <E extends CanonicalElement>(e: E, clock: Clock): E => ({
  ...e,
  version: clock.version,
  versionNonce: clock.nonce,
});

/** The element as a tombstone: content kept, `isDeleted` set, clock bumped. */
export const tombstone = (e: CanonicalElement, now: number, random?: () => number): CanonicalElement =>
  withClock({ ...e, isDeleted: true, updated: now }, engineClock(clockOf(e), undefined, random));

/** A tombstone brought back: `isDeleted` cleared, clock bumped. */
export const revive = (e: CanonicalElement, now: number, random?: () => number): CanonicalElement =>
  withClock({ ...e, isDeleted: false, updated: now }, engineClock(clockOf(e), undefined, random));

/**
 * Upstream's reconcile between two copies of one element: the higher version wins, ties go to the lower nonce.
 * Deterministic and order-independent, so every replica converges on the same copy.
 */
export const reconcile = <E extends CanonicalElement>(local: E, incoming: E): E =>
  supersedes(clockOf(incoming), clockOf(local)) ? incoming : local;
