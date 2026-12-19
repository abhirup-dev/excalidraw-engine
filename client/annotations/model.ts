export type Message = { id: string; text: string; created: number; edited?: number; links: string[] };
export type Thread = { id: string; ids: string[]; messages: Message[]; resolved: boolean; created: number };

export type Point = [number, number];
export type Shape = {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  containerId?: string;
  text?: string;
  name?: string;
  points?: Point[];
  polygon?: boolean;
};
export function box([x, y]: Point, [a, b]: Point) {
  return { left: Math.min(x, a), top: Math.min(y, b), right: Math.max(x, a), bottom: Math.max(y, b) };
}
export function bounds(e: Shape) {
  const { x, y, width: w, height: h, angle } = e;
  const c = Math.cos(angle || 0),
    s = Math.sin(angle || 0);
  const points = e.points ?? [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  const b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const [i, j] of points) {
    const a = x + w / 2 + (i - w / 2) * c - (j - h / 2) * s,
      d = y + h / 2 + (i - w / 2) * s + (j - h / 2) * c;
    b.left = Math.min(a, b.left);
    b.right = Math.max(a, b.right);
    b.top = Math.min(d, b.top);
    b.bottom = Math.max(d, b.bottom);
  }
  return b;
}
function hit(e: Shape, [px, py]: Point, t: number) {
  const w = e.width / 2,
    h = e.height / 2,
    dx = px - e.x - w,
    dy = py - e.y - h,
    c = Math.cos(e.angle || 0),
    s = Math.sin(e.angle || 0);
  const x = dx * c + dy * s,
    y = dy * c - dx * s;
  if (e.points) {
    let inside = false;
    const X = x + w,
      Y = y + h;
    for (let i = 1; i < e.points.length; i++) {
      const [a, b] = e.points[i - 1]!,
        [u, v] = e.points[i]!,
        p = u - a,
        q = v - b;
      const k = Math.max(0, Math.min(1, ((X - a) * p + (Y - b) * q) / (p * p + q * q || 1)));
      if (Math.hypot(X - a - k * p, Y - b - k * q) <= t) return true;
      if (b > Y !== v > Y && X < a + ((Y - b) * p) / q) inside = !inside;
    }
    return !!e.polygon && inside;
  }
  const a = Math.abs(x) / (Math.abs(w) + t),
    b = Math.abs(y) / (Math.abs(h) + t);
  return e.type === "ellipse" ? a * a + b * b <= 1 : e.type === "diamond" ? a + b <= 1 : a <= 1 && b <= 1;
}
export function targets(scene: Shape[], start: Point, end: Point, zoom: number) {
  const r = box(start, end),
    drag = Math.hypot(start[0] - end[0], start[1] - end[1]) * zoom > 4;
  const ids = new Set<string>();
  for (let i = scene.length - 1; i >= 0; i--) {
    const e = scene[i]!;
    if (drag) {
      const b = bounds(e);
      if (b.left > r.right || b.top > r.bottom || b.right < r.left || b.bottom < r.top) continue;
    } else if (!hit(e, end, 5 / zoom)) continue;
    ids.add(e.containerId || e.id);
    if (!drag) break;
  }
  return [...ids];
}
export type Review = { threads: Thread[]; labels: Record<string, string> };
export function readReview(raw: string | null): Review {
  if (raw === null) return { threads: [], labels: {} };
  const data: Review = JSON.parse(raw);
  const strings = (x: string[]) => Array.isArray(x) && x.every((v) => typeof v === "string");
  if (
    !data.labels ||
    !Object.values(data.labels).every((v) => typeof v === "string") ||
    !Array.isArray(data.threads) ||
    !data.threads.every(
      (t) =>
        typeof t.id === "string" &&
        strings(t.ids) &&
        typeof t.resolved === "boolean" &&
        Number.isFinite(t.created) &&
        Array.isArray(t.messages) &&
        t.messages.length &&
        t.messages.every(
          (m) =>
            typeof m.id === "string" &&
            typeof m.text === "string" &&
            Number.isFinite(m.created) &&
            strings(m.links),
        ),
    )
  )
    throw Error("Invalid comment data");
  return data;
}
