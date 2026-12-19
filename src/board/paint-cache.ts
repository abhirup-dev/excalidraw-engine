// Herdr's rough paths (`paints`), computed per element on demand and cached by clock (docs/PLATFORM-PROPOSAL.md
// section 2.2: derived render data, never stored). An element's paints depend only on the element, except an arrow or
// line with a label, whose stroke is cut where the label sits; the label's clock is part of that key.
import type { CanvasElement } from "../canvas/types.ts";
import { withPaints } from "./paints.ts";

type Clocked = CanvasElement & { readonly version?: number; readonly versionNonce?: number };

const clock = (e: Clocked | undefined): string => (e ? `${e.version ?? 0}.${e.versionNonce ?? 0}` : "-");

export class PaintCache {
  /** One entry per element id: the key it was painted for and the result. */
  private readonly entries = new Map<string, { key: string; painted: CanvasElement }>();
  hits = 0;
  misses = 0;

  /** The element with `paints`, from cache when neither it nor its label changed. Text elements carry none. */
  paint(e: CanvasElement, label?: CanvasElement): CanvasElement {
    if (e.type === "text") return e;
    const key = `${clock(e as Clocked)}|${clock(label as Clocked | undefined)}`;
    const hit = this.entries.get(e.id);
    if (hit?.key === key) {
      this.hits++;
      return hit.painted;
    }
    this.misses++;
    const [painted] = withPaints(label ? [e, label] : [e]);
    this.entries.set(e.id, { key, painted: painted as CanvasElement });
    return painted as CanvasElement;
  }

  /** Drops entries for elements that no longer exist. */
  forget(id: string): void {
    this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }
}
