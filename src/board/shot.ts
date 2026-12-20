import type { Shot } from "../canvas/camera.ts";
import { sceneBounds } from "../canvas/scene.ts";
import type { CanvasElement } from "../canvas/types.ts";
import { BoardError } from "./store.ts";
import { cameraOptionsSchema } from "./render-schema.ts";

export function cameraShot(body: Record<string, unknown>, scene: ReadonlyMap<string, CanvasElement>): Shot {
  const parsed = cameraOptionsSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BoardError(issue?.message ?? "Invalid camera options");
  }
  const { action, viewer = "all", duration = 400, padding = 84, zoom, ids } = parsed.data;
  const xy = action === "center" || action === "pan";
  const shot: Shot = {
    type: "camera",
    action,
    viewer,
    duration,
    padding,
    x: xy ? (parsed.data.x ?? 0) : 0,
    y: xy ? (parsed.data.y ?? 0) : 0,
  };
  if (zoom !== undefined) shot.zoom = zoom;
  const { x, y, width, height } = parsed.data;
  if (action === "focus" && x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    shot.bounds = { minX: x, minY: y, maxX: x + width, maxY: y + height };
    return shot;
  }
  if (action === "focus" || action === "fit") {
    let order = [...scene.values()];
    if (action === "focus") {
      if (!ids?.length || ids.some((id) => !scene.has(id)))
        throw new BoardError("Focus requires existing element IDs. Use board describe.");
      order = ids.map((id) => scene.get(id)!);
    }
    const bounds = sceneBounds(order);
    if (!bounds) throw new BoardError("Cannot frame an empty scene");
    shot.bounds = bounds;
  }
  return shot;
}
