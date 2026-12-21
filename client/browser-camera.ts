import type { ExcalidrawImperativeAPI, Zoom } from "@excalidraw/excalidraw/types";
import { type CameraInsets, type Shot, frameShot, interpolateCamera } from "../src/canvas/camera.ts";

// Animate one shot at a time. Never leave a frame running across a document switch.
export function browserCamera(api: ExcalidrawImperativeAPI, viewer = "web", offsets?: () => CameraInsets) {
  let frame = 0;
  function move(shot: Shot) {
    if (shot.viewer !== "all" && shot.viewer !== viewer) return;
    const { width, height, scrollX, scrollY, zoom } = api.getAppState();
    const from = { zoom: zoom.value, offsetX: scrollX * zoom.value, offsetY: scrollY * zoom.value };
    const goal = frameShot(from, width, height, shot, offsets?.());
    const start = performance.now(),
      duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : shot.duration;
    cancelAnimationFrame(frame);
    function step() {
      const t = duration ? Math.min(1, (performance.now() - start) / duration) : 1;
      const cam = interpolateCamera(from, goal, t);
      api.updateScene({
        appState: { zoom: { value: cam.zoom } as Zoom, scrollX: cam.offsetX / cam.zoom, scrollY: cam.offsetY / cam.zoom },
        captureUpdate: "NEVER",
      });
      if (t < 1) frame = requestAnimationFrame(step);
    }
    step();
  }
  return { move, stop: () => cancelAnimationFrame(frame) };
}
