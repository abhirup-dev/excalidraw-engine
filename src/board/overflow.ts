// Label-width warnings for add/apply/update. A label wider than its shape is clipped or wraps
// tall; say so with the element id first. Arrow length is a separate warning.
import type { BoardElement } from "./store.ts";
import { getFontEntry } from "./upstream/core/render/fonts.js";
import { measureTextWidth } from "./upstream/core/render/text-metrics.js";

const BOXES = new Set(["rectangle", "ellipse", "diamond"]);
const word = (type: string) => (type === "rectangle" ? "rect" : type);

const fontSizeOf = (el: BoardElement, label: { fontSize?: unknown }): number => {
  if (typeof label.fontSize === "number" && Number.isFinite(label.fontSize)) return label.fontSize;
  if (typeof el.fontSize === "number" && Number.isFinite(el.fontSize)) return el.fontSize;
  return 20;
};

/** Text inside a container keeps this far from its edges on each side (Excalidraw's BOUND_TEXT_PADDING). */
const PADDING = 5;
/** A relabel never grows a box wider than this: past it the label wraps and the overflow warning stays. */
export const MAX_FIT_WIDTH = 1600;

/** Excalidraw's computeContainerDimensionForBoundText: the box size that holds `dimension` of text. */
function containerDimension(dimension: number, type: string): number {
  const d = Math.ceil(dimension) + PADDING * 2;
  if (type === "ellipse") return Math.round((d / Math.sqrt(2)) * 2);
  if (type === "diamond") return 2 * d;
  return d;
}

/**
 * The size a labelled box needs to show its label unwrapped (what the SDK gives a box created without a size), or
 * null when the element is not a labelled box.
 */
export function labelFit(el: BoardElement): { width: number; height: number; textWidth: number } | null {
  if (!BOXES.has(el.type) || !el.label || typeof el.label !== "object") return null;
  const label = el.label as { text?: unknown; fontSize?: unknown; fontFamily?: unknown };
  if (typeof label.text !== "string" || !label.text) return null;
  const familyOf = (v: unknown) => (typeof v === "number" || typeof v === "string" ? v : undefined);
  const entry = getFontEntry(familyOf(label.fontFamily) ?? familyOf(el.fontFamily));
  const size = fontSizeOf(el, label);
  const lines = label.text.split("\n");
  const textWidth = Math.max(...lines.map((line) => measureTextWidth(line, `${size}px ${entry.family}`)));
  const textHeight = lines.length * size * entry.metrics.lineHeight;
  return {
    width: containerDimension(textWidth, el.type),
    height: containerDimension(textHeight, el.type),
    textWidth,
  };
}

/** One warning per labelled box whose text is wider than the box. Empty when every label fits. */
export function labelOverflowWarnings(elements: readonly BoardElement[]): string[] {
  const warnings: string[] = [];
  for (const el of elements) {
    if (typeof el.width !== "number" || !Number.isFinite(el.width)) continue;
    const fit = labelFit(el);
    if (fit && fit.textWidth > el.width)
      warnings.push(
        `${word(el.type)} ${el.id}: label needs ~${Math.ceil(fit.textWidth)}px width (has ${Math.round(el.width)})`,
      );
  }
  return warnings;
}
