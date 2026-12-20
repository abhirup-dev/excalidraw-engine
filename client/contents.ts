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

export type SectionBounds = { x: number; y: number; width: number; height: number };
export type ViewportBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];
export type Section = {
  id: string;
  title: string;
  order: number;
  x: number;
  y: number;
  frame: boolean;
  bounds: SectionBounds;
};

function rectOf(e: Item): SectionBounds {
  const x2 = e.x + e.width;
  const y2 = e.y + e.height;
  return {
    x: Math.min(e.x, x2),
    y: Math.min(e.y, y2),
    width: Math.max(1, Math.abs(e.width)),
    height: Math.max(1, Math.abs(e.height)),
  };
}

// Named frames carry their full bounds. Unframed large numbered titles store
// their heading anchor bounds; full section extent is computed only on navigate.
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
      bounds: rectOf(e),
    });
  }
  return out.sort((a, b) => a.order - b.order || a.y - b.y || a.x - b.x);
}

// Compute only on navigation. A section starts at its title and ends before
// the next column / row of headings. Always read current element positions.
export function destination(items: readonly Item[], id: string): string | SectionBounds | undefined {
  const sections = contents(items);
  const start = sections.find((s) => s.id === id);
  if (!start) return;
  if (start.frame) return id;
  const { x, y } = start;
  let right = Infinity;
  let bottom = Infinity;
  for (const s of sections) {
    if (s.frame || s.id === id) continue;
    if (s.x > x + 48 && Math.abs(s.y - y) < 48) right = Math.min(right, s.x);
    if (s.y > y + 48 && Math.abs(s.x - x) < 48) bottom = Math.min(bottom, s.y);
  }
  let maxX = x;
  let maxY = y;
  for (const e of items) {
    if (e.isDeleted || e.frameId || e.x < x - 8 || e.x >= right - 8 || e.y < y - 8 || e.y >= bottom - 8) continue;
    maxX = Math.max(maxX, e.x + e.width);
    maxY = Math.max(maxY, e.y + e.height);
  }
  return { x, y, width: Math.max(1, maxX - x), height: Math.max(1, maxY - y) };
}

// Match a visible scene rect [minX, minY, maxX, maxY] against cached frame
// bounds and heading anchors. Returns "" on empty or whole-board views.
export function sectionAtViewport(sections: readonly Section[], view: ViewportBounds): string {
  const [vMinX, vMinY, vMaxX, vMaxY] = view;
  const vW = vMaxX - vMinX;
  const vH = vMaxY - vMinY;
  if (!sections.length || vW <= 0 || vH <= 0) return "";
  const vArea = vW * vH;
  const vCx = (vMinX + vMaxX) / 2;
  const vCy = (vMinY + vMaxY) / 2;
  let fullyVisible = 0;
  let best = { id: "", centerInside: false, area: Infinity, dist: Infinity };
  for (const s of sections) {
    const { x, y, width, height } = s.bounds;
    const iW = Math.min(vMaxX, x + width) - Math.max(vMinX, x);
    const iH = Math.min(vMaxY, y + height) - Math.max(vMinY, y);
    if (iW <= 0 || iH <= 0) continue;
    const sArea = Math.max(1, width * height);
    const inSection = (iW * iH) / sArea;
    if (inSection >= 0.85) fullyVisible++;
    const centerInside = s.frame && vCx >= x && vCx <= x + width && vCy >= y && vCy <= y + height;
    if (!centerInside && inSection < 0.5 && (iW * iH) / vArea < 0.35) continue;
    const dist = Math.hypot(x + width / 2 - vCx, y + height / 2 - vCy);
    const better =
      !best.id ||
      (centerInside && !best.centerInside) ||
      (centerInside === best.centerInside &&
        (centerInside ? sArea < best.area || (sArea === best.area && dist < best.dist) : dist < best.dist));
    if (better) best = { id: s.id, centerInside, area: sArea, dist };
  }
  return sections.length > 1 && fullyVisible === sections.length ? "" : best.id;
}
