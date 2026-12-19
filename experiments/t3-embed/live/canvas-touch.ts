import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

// Keep browser scrolling available on the surrounding thread and controls.
// Excalidraw owns pointer tracking, including transitions from drag to pinch.
export function containTouches(root: HTMLElement) {
  function claim(e: TouchEvent) {
    if (e.cancelable && e.target instanceof Element && e.target.closest("canvas.interactive")) {
      e.preventDefault();
    }
  }
  root.addEventListener("touchstart", claim, {capture:true, passive:false});
  root.addEventListener("touchmove", claim, {capture:true, passive:false});
}

export function bindPan(api: ExcalidrawImperativeAPI, button: HTMLButtonElement) {
  const pan = () => api.getAppState().activeTool.type === "hand";
  const render = () => {
    document.querySelector('#mount')?.classList.toggle('pan', pan());
    const label = pan() ? "Edit" : "Pan";
    if (button.textContent !== label) button.textContent = label;
  };
  button.onclick = () => {
    api.setActiveTool({type:pan() ? "selection" : "hand"});
  };
  api.onChange(render);
  if (navigator.maxTouchPoints || matchMedia("(pointer:coarse)").matches)
    api.setActiveTool({type:"hand"});
  render();
}
