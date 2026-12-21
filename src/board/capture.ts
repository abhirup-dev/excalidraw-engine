import { getCommonBounds } from "@excalidraw/element";
import Flatbush from "flatbush";
import { attachment } from "../core/media.ts";
import { isCanvasElement } from "../canvas/types.ts";
import { oversizedLabel } from "./layout.ts";
import { screenshot } from "./domain.ts";
import type { CaptureOptions } from "./capture-schema.ts";
import { type BoardElement, BoardError } from "./store.ts";
import { findFrame, selectElements } from "./upstream/core/render/index.js";

function bounds(e: BoardElement) {
  const [x, y, right, bottom] = getCommonBounds([e] as unknown as Parameters<typeof getCommonBounds>[0]);
  if (![x, y, right, bottom].every(Number.isFinite)) throw new BoardError(`Invalid geometry for ${e.id}`);
  return { x, y, right, bottom };
}
type Box = ReturnType<typeof bounds>;
const outside = (a: Box, b: Box) => a.x < b.x || a.y < b.y || a.right > b.right || a.bottom > b.bottom;

function select(all: BoardElement[], o: CaptureOptions) {
  if (o.frameId) {
    findFrame(all, o.frameId);
    const ids = all.filter((e) => e.id === o.frameId || e.frameId === o.frameId).map((e) => e.id);
    return selectElements(all, ids) as BoardElement[];
  }
  if (o.groupId) {
    const ids = all.filter((e) => Array.isArray(e.groupIds) && e.groupIds.includes(o.groupId)).map((e) => e.id);
    if (!ids.length) throw new BoardError(`Unknown group: ${o.groupId}`, 404);
    return selectElements(all, ids) as BoardElement[];
  }
  return o.elementIds ? (selectElements(all, o.elementIds) as BoardElement[]) : all;
}

type Finding = { code: string; id: string; detail: string };
type TextBox = { id: string; box: Box };
type Context = { byId: Map<string, BoardElement>; crop: Box | undefined; findings: Finding[] };

// Returns true for visible text that also needs collision checks.
function checkElement(e: BoardElement, b: Box, { byId, crop, findings }: Context) {
  const warn = (code: string, detail: string) => findings.push({ code, id: e.id, detail });
  if (e.type === "image" && !attachment(e)) warn("missing_image", "Restore or replace the missing image");
  if (e.frameId) {
    const frame = byId.get(String(e.frameId));
    if (!frame || !["frame", "magicframe"].includes(frame.type)) warn("missing_frame", `Missing frame ${e.frameId}`);
    else if (outside(b, bounds(frame))) warn("frame_clip", `Extends outside frame ${frame.id}`);
  }
  for (const ref of [e.startBinding, e.endBinding]) {
    if (ref && typeof ref === "object" && "elementId" in ref && !byId.has(String(ref.elementId)))
      warn("missing_binding", `Missing endpoint ${ref.elementId}`);
  }
  if (e.type !== "text" || e.opacity === 0 || !String(e.text ?? "").trim()) return false;
  if (crop && outside(b, crop)) warn("crop_text", "Expand the region to include the full text");
  if (e.containerId) {
    const parent = byId.get(String(e.containerId));
    if (!parent) warn("missing_container", `Missing label container ${e.containerId}`);
    else if (
      isCanvasElement(parent) &&
      (parent.type === "arrow" || parent.type === "line") &&
      isCanvasElement(e) &&
      e.type === "text" &&
      oversizedLabel(parent, e)
    )
      warn("arrow_label", `Increase the label segment length on ${parent.id}`);
    else if (!parent.angle && ["rectangle", "ellipse", "diamond"].includes(parent.type) && outside(b, bounds(parent)))
      warn("label_overflow", `Resize container ${parent.id} or shorten the label`);
  }
  return true;
}
function checkOverlaps(texts: TextBox[], findings: Finding[]) {
  // Decorative layers routinely overlap. Report only intersecting text boxes,
  // with one concrete earlier neighbor per label to bound the output.
  if (texts.length > 1) {
    const index = new Flatbush(texts.length);
    for (const { box: b } of texts) index.add(b.x, b.y, b.right, b.bottom);
    index.finish();
    for (const [i, { id, box: b }] of texts.entries()) {
      index.collides(b.x, b.y, b.right, b.bottom, (j) => {
        const other = texts[j];
        if (!other || j >= i) return false;
        const { x: l, y: t, right: r, bottom: d } = other.box;
        if (Math.min(r, b.right) - Math.max(l, b.x) <= 1 || Math.min(d, b.bottom) - Math.max(t, b.y) <= 1) return false;
        findings.push({ code: "text_overlap", id, detail: `Check text against ${other.id}` });
        return true;
      });
    }
  }
}

// Use the same world geometry as the headless renderer, including rotated shapes
// and negative line points. A crop is a viewport, not an isolated selection.
export async function capture(all: BoardElement[], o: CaptureOptions, withImage: (e: BoardElement) => BoardElement) {
  const byId = new Map(all.map((e) => [e.id, e]));
  const crop = o.region && { ...o.region, right: o.region.x + o.region.width, bottom: o.region.y + o.region.height };
  const findings: Finding[] = [];
  const selected: BoardElement[] = [];
  const scene = select(all, o);
  const texts: TextBox[] = [];
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const raw of scene) {
    const b = bounds(raw);
    if (crop && (b.right <= crop.x || b.bottom <= crop.y || b.x >= crop.right || b.y >= crop.bottom)) continue;
    const e = raw.type === "image" ? withImage(raw) : raw;
    selected.push(e);
    x = Math.min(x, b.x);
    y = Math.min(y, b.y);
    right = Math.max(right, b.right);
    bottom = Math.max(bottom, b.bottom);
    if (!checkElement(e, b, { byId, crop, findings })) continue;
    if (!e.angle)
      texts.push({
        id: e.id,
        box: crop
          ? {
              x: Math.max(b.x, crop.x),
              y: Math.max(b.y, crop.y),
              right: Math.min(b.right, crop.right),
              bottom: Math.min(b.bottom, crop.bottom),
            }
          : b,
      });
  }
  checkOverlaps(texts, findings);
  const count = selected.length;
  const frame = o.frameId ? byId.get(o.frameId) : undefined;
  if (frame) ({ x, y, right, bottom } = bounds(frame));
  const area = o.region ?? (count ? { x, y, width: right - x, height: bottom - y } : null);
  const { elementIds: _ids, groupId: _group, ...renderOptions } = o;
  // Preserve bindings, off-crop strokes and frame clipping. The renderer applies
  // the exact viewport after scene preparation. Only load intersecting image bytes.
  if (!o.format || !count) return { count, bounds: area, findings };
  const images = new Map(selected.filter((e) => e.type === "image").map((e) => [e.id, e]));
  const renderElements = crop ? scene.map((e) => images.get(e.id) ?? e) : selected;
  const image = await screenshot(renderElements, renderOptions);
  return { count, bounds: area, findings, image: { success: true, ...image } };
}
