type Item = {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isDeleted?: boolean;
  name?: string | null;
  text?: string;
  fontSize?: number;
  frameId?: string | null;
  containerId?: string | null;
};
export type Section = { id: string; title: string; order: number; x: number; y: number; frame: boolean };

// Named frames are explicit boundaries. On unframed diagrams accept large,
// numbered standalone titles, excluding labels, body copy and numbered data.
export function contents(items: readonly Item[]): Section[] {
  const out: Section[] = [];
  for (const e of items) {
    if (e.isDeleted) continue;
    const frame = e.type === "frame";
    if (!frame && (e.type !== "text" || e.containerId || e.frameId || (e.fontSize ?? 0) < 28)) continue;
    const title = (frame ? e.name : e.text)?.trim();
    if (!title || title.includes("\n")) continue;
    const prefix = /^(\d{1,3})(?:[.):–—-]\s+|\s{2,}|\s+(?=\p{L})).+/u.exec(title);
    if (!frame && !prefix) continue;
    out.push({
      id: e.id,
      title: title.replace(/\s+/g, " "),
      order: prefix ? Number(prefix[1]) : Infinity,
      x: e.x,
      y: e.y,
      frame,
    });
  }
  return out.sort((a, b) => a.order - b.order || a.y - b.y || a.x - b.x);
}

// Compute only on navigation. A section starts at its title and ends before
// the next column / row of headings. Always read current element positions.
export function destination(items: readonly Item[], id: string) {
  const sections = contents(items);
  const start = sections.find((s) => s.id === id);
  if (!start) return;
  if (start.frame) return id;
  const { x, y } = start;
  let right = Infinity,
    bottom = Infinity;
  for (const s of sections) {
    if (s.frame || s.id === id) continue;
    if (s.x > x + 48 && Math.abs(s.y - y) < 48) right = Math.min(right, s.x);
    if (s.y > y + 48 && Math.abs(s.x - x) < 48) bottom = Math.min(bottom, s.y);
  }
  let maxX = x,
    maxY = y;
  for (const e of items) {
    if (e.isDeleted || e.frameId || e.x < x - 8 || e.x >= right - 8 || e.y < y - 8 || e.y >= bottom - 8) continue;
    maxX = Math.max(maxX, e.x + e.width);
    maxY = Math.max(maxY, e.y + e.height);
  }
  return { x, y, width: Math.max(1, maxX - x), height: Math.max(1, maxY - y) };
}
