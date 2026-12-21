import type { ExcalidrawImperativeAPI as API } from "@excalidraw/excalidraw/types";
import { targets, type Shape } from "../client/annotations/model";
import { nativeToolbar } from "../client/native-bridge";

// The native sidebar and inspector can shrink a desktop canvas to phone width.
export const isPhone = matchMedia(nativeToolbar ? "not all" : "(max-width: 699px), (pointer: coarse) and (max-height: 500px) and (max-width: 960px)");
// Delay selection until a tap can no longer become a comment gesture.
// Hand off movement to Excalidraw using the original press coordinates.
export function gestures(api: API, comment: (id?: string) => void) {
  const ctrl = new AbortController();
  const options = { signal: ctrl.signal, capture: true };
  const editor = document.getElementById("editor")!;
  const tapDelay = 300;
  const tapSlop = 10;
  type Press = { event: PointerEvent; canvas: HTMLCanvasElement; id: string; double: boolean };
  let press: Press | undefined;
  let pending: { event: PointerEvent; id: string; timer: number } | undefined;

  function hit(e: MouseEvent) {
    const s = api.getAppState();
    const p: [number, number] = [
      (e.clientX - s.offsetLeft) / s.zoom.value - s.scrollX,
      (e.clientY - s.offsetTop) / s.zoom.value - s.scrollY,
    ];
    return targets(api.getSceneElements() as unknown as Shape[], p, p, s.zoom.value)[0];
  }
  function available(canvas: EventTarget | null) {
    if (
      !isPhone.matches ||
      !(canvas instanceof HTMLCanvasElement) ||
      api.isDestroyed ||
      window.agentComments?.visible ||
      document.body.classList.contains("classic-editor")
    )
      return false;
    const state = api.getAppState();
    return !state.editingTextElement && ["selection", "hand"].includes(state.activeTool.type);
  }
  function distance(a: MouseEvent, b: MouseEvent) {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }
  function cancelPending() {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
  }
  function handOff() {
    if (!press) return;
    const { canvas, event } = press;
    press = undefined;
    canvas.dispatchEvent(new PointerEvent("pointerdown", event));
  }

  editor.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isTrusted) return; // A press handed back to Excalidraw.
      if (!e.isPrimary) {
        cancelPending();
        handOff();
        return;
      }
      const first = pending;
      cancelPending();
      const canvas = e.target;
      if (
        !(canvas instanceof HTMLCanvasElement) ||
        !available(canvas) ||
        e.button !== 0 ||
        e.shiftKey ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey
      )
        return;
      const id = hit(e);
      if (!id) return;
      press = {
        event: e,
        canvas,
        id,
        double:
          !!first &&
          first.id === id &&
          first.event.pointerType === e.pointerType &&
          e.timeStamp - first.event.timeStamp <= tapDelay &&
          distance(first.event, e) <= 26,
      };
      e.preventDefault();
      e.stopImmediatePropagation();
      canvas.setPointerCapture(e.pointerId);
    },
    options,
  );

  editor.addEventListener(
    "pointermove",
    (e) => {
      if (press?.event.pointerId === e.pointerId && distance(press.event, e) > tapSlop) handOff();
    },
    options,
  );

  editor.addEventListener(
    "pointercancel",
    (e) => {
      if (press?.event.pointerId === e.pointerId) press = undefined;
      cancelPending();
    },
    options,
  );

  editor.addEventListener(
    "pointerup",
    (e) => {
      const start = press;
      if (start?.event.pointerId !== e.pointerId) return;
      press = undefined;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (
        !available(start.canvas) ||
        e.timeStamp - start.event.timeStamp > 420 ||
        distance(start.event, e) > tapSlop ||
        hit(e) !== start.id
      )
        return;
      if (start.double) {
        comment(start.id);
        return;
      }
      const id = start.id;
      pending = {
        event: e,
        id,
        timer: window.setTimeout(() => {
          pending = undefined;
          if (!available(start.canvas) || !api.getSceneElements().some((el) => el.id === id)) return;
          if (api.getAppState().activeTool.type === "hand") api.setActiveTool({ type: "selection" });
          api.selection.select(id);
        }, tapDelay),
      };
    },
    options,
  );

  // Excalidraw has separate native touch and mouse paths for double-click editing.
  editor.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1 || !available(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    { ...options, passive: false },
  );
  editor.addEventListener(
    "dblclick",
    (e) => {
      if (!isPhone.matches) {
        // Let the OS recognize double clicks without delaying pans or selection.
        if (!(e.target instanceof HTMLCanvasElement) || api.isDestroyed ||
            e.button !== 0 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey ||
            window.agentComments?.visible) return;
        const state = api.getAppState();
        if (state.editingTextElement || (!state.viewModeEnabled && state.activeTool.type !== "hand")) return;
        const id = hit(e);
        if (!id) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        comment(id);
        return;
      }
      if (!available(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    options,
  );
  return {
    cancelTap() {
      if (!pending && !press) return false;
      press = undefined;
      cancelPending();
      return true;
    },
    dispose() {
      cancelPending();
      ctrl.abort();
    },
  };
}
