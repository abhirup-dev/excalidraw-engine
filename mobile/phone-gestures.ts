import type { ExcalidrawImperativeAPI as API } from "@excalidraw/excalidraw/types";
import { targets, type Shape } from "../client/annotations/model";
export const isPhone = matchMedia("(max-width:699px)");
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
  // WebKit can omit dblclick while the hand tool captures the pointer.
  // Observe taps without intercepting a single press or delaying a pan.
  let down: PointerEvent | undefined;
  let last: PointerEvent | undefined;
  function navigating(e: MouseEvent) {
    if (isPhone.matches || !(e.target instanceof HTMLCanvasElement) || api.isDestroyed ||
        e.button !== 0 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
    const state = api.getAppState();
    return !state.editingTextElement && (state.viewModeEnabled || state.activeTool.type === "hand");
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
        last = down = undefined;
        cancelPending();
        handOff();
        return;
      }
      if (!isPhone.matches) {
        down = navigating(e) && !window.agentComments?.visible ? e : undefined;
        if (!down) last = undefined;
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
      if (down && distance(down, e) > tapSlop) down = last = undefined;
      if (press?.event.pointerId === e.pointerId && distance(press.event, e) > tapSlop) handOff();
    },
    options,
  );

  editor.addEventListener(
    "pointercancel",
    (e) => {
      last = down = undefined;
      if (press?.event.pointerId === e.pointerId) press = undefined;
      cancelPending();
    },
    options,
  );

  editor.addEventListener(
    "pointerup",
    (e) => {
      if (down) {
        const first = last;
        const start = down;
        last = down = undefined;
        if (e.pointerId !== start.pointerId || !navigating(e) || window.agentComments?.visible ||
            distance(start, e) > tapSlop || e.timeStamp - start.timeStamp > 420) return;
        if (first && e.pointerType === first.pointerType && e.timeStamp - first.timeStamp <= 400 &&
            distance(first, e) <= tapSlop) {
          const id = hit(e);
          if (id && id === hit(first)) comment(id);
        } else last = e;
        return;
      }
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
        if (!navigating(e)) return;
        const id = hit(e);
        if (!id) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!window.agentComments?.visible) comment(id);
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
