import type { Shot } from "../canvas/camera.ts";
import { sceneBounds } from "../canvas/scene.ts";
import type { CanvasElement } from "../canvas/types.ts";
import { BoardError } from "./store.ts";

export function cameraShot(body: Record<string, unknown>, scene: ReadonlyMap<string, CanvasElement>): Shot {
  const { action, viewer = "all", duration = 400, padding = 84, zoom, ids } = body;
  if (action !== "focus" && action !== "fit" && action !== "pan" && action !== "zoom" && action !== "center")
    throw new BoardError("Expected focus, fit, pan, zoom or center");
  if (viewer !== "all" && viewer !== "mac" && viewer !== "herdr")
    throw new BoardError("Viewer must be mac, herdr or all");
  const number = (v: unknown, key: string, min: number, max: number) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
      throw new BoardError(key + " must be between " + min + " and " + max);
    return v;
  };
  const xy = action === "center" || action === "pan";
  const shot: Shot = {
    type: "camera",
    action,
    viewer,
    duration: number(duration, "duration", 0, 10000),
    padding: number(padding, "padding", 0, 1000),
    x: xy ? number(body.x, "x", -1e7, 1e7) : 0,
    y: xy ? number(body.y, "y", -1e7, 1e7) : 0,
  };
  if (action === "zoom" || zoom !== undefined) shot.zoom = number(zoom, "zoom", 0.1, 8);
  if (action === "focus" || action === "fit") {
    let order = [...scene.values()];
    if (action === "focus") {
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !scene.has(id)))
        throw new BoardError("Focus requires existing element IDs. Use canvas describe.");
      order = ids.map((id) => scene.get(id)!);
    }
    const bounds = sceneBounds({ order, byId: scene, rev: 0 });
    if (!bounds) throw new BoardError("Cannot frame an empty scene");
    shot.bounds = bounds;
  }
  return shot;
}
