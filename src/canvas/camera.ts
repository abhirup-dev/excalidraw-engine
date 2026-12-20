// World <-> screen: screen = world * zoom + offset. Pure, so it is unit-tested and shared.
import type { Point } from "./types.ts";

export interface Camera {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly zoom: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;

export const toScreen = (c: Camera, [x, y]: Point): Point => [x * c.zoom + c.offsetX, y * c.zoom + c.offsetY];
export const toWorld = (c: Camera, [x, y]: Point): Point => [(x - c.offsetX) / c.zoom, (y - c.offsetY) / c.zoom];

export const pan = (c: Camera, dx: number, dy: number): Camera => ({
  ...c,
  offsetX: c.offsetX + dx,
  offsetY: c.offsetY + dy,
});

/** Zoom by `factor`, keeping the world point under screen point `at` where it is. */
export function zoomAt(c: Camera, factor: number, at: Point): Camera {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, c.zoom * factor));
  const [wx, wy] = toWorld(c, at);
  return { zoom, offsetX: at[0] - wx * zoom, offsetY: at[1] - wy * zoom };
}

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** A camera showing `b` centred in a `w` x `h` viewport with `pad` px around it, never zoomed past 1. */
export function fit(b: Bounds, w: number, h: number, pad = 40): Camera {
  const bw = Math.max(1, b.maxX - b.minX);
  const bh = Math.max(1, b.maxY - b.minY);
  const zoom = Math.min(1, Math.max(MIN_ZOOM, Math.min((w - 2 * pad) / bw, (h - 2 * pad) / bh)));
  return { zoom, offsetX: (w - bw * zoom) / 2 - b.minX * zoom, offsetY: (h - bh * zoom) / 2 - b.minY * zoom };
}

/** A transient shot. Board coordinates are independent of each viewer's pixel dimensions. */
export interface Shot {
  type: "camera";
  action: "fit" | "focus" | "center" | "pan" | "zoom";
  viewer: "all" | "mac" | "herdr";
  duration: number;
  padding: number;
  x: number;
  y: number;
  zoom?: number;
  bounds?: Bounds;
}

/** Screen-pixel insets occupied by floating UI controls or drawers on each side of the viewport. */
export interface CameraInsets {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
}

function axisInsets(size: number, start: number, end: number, pad: number): [number, number] {
  const s = Math.max(0, start);
  const e = Math.max(0, end);
  if (s + e >= size) {
    const p = Math.min(size / 3, pad);
    return [p, p];
  }
  const a = Math.max(s, pad);
  const b = Math.max(e, pad);
  if (a + b < size) return [a, b];
  const room = Math.max(0, (size - s - e) / 3);
  return [Math.max(s, Math.min(pad, s + room)), Math.max(e, Math.min(pad, e + room))];
}

export function frameShot(cam: Camera, w: number, h: number, shot: Shot, insets?: CameraInsets): Camera {
  const pad = Math.min(w / 3, h / 3, shot.padding);
  const [left, right] = axisInsets(w, insets?.left ?? 0, insets?.right ?? 0, pad);
  const [top, bottom] = axisInsets(h, insets?.top ?? 0, insets?.bottom ?? 0, pad);
  const availW = Math.max(1, w - left - right);
  const availH = Math.max(1, h - top - bottom);
  const center: Point = [left + availW / 2, top + availH / 2];
  const [x, y] = toWorld(cam, center);
  const b = shot.bounds;
  const target = b
    ? Math.min(availW / Math.max(1, b.maxX - b.minX), availH / Math.max(1, b.maxY - b.minY))
    : cam.zoom;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, shot.zoom ?? target));
  const cx = b ? (b.minX + b.maxX) / 2 : shot.action === "center" ? shot.x : x + shot.x;
  const cy = b ? (b.minY + b.maxY) / 2 : shot.action === "center" ? shot.y : y + shot.y;
  return { zoom, offsetX: center[0] - cx * zoom, offsetY: center[1] - cy * zoom };
}
export function interpolateCamera(a: Camera, b: Camera, progress: number): Camera {
  const t = Math.min(1, Math.max(0, progress));
  if (t === 1) return b;
  const u = t * t * (3 - 2 * t);
  return {
    zoom: a.zoom + (b.zoom - a.zoom) * u,
    offsetX: a.offsetX + (b.offsetX - a.offsetX) * u,
    offsetY: a.offsetY + (b.offsetY - a.offsetY) * u,
  };
}
