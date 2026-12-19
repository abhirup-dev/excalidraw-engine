import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "./text-focus.css";

/** Keep the native Excalidraw text editor visible while the phone keyboard is open. */
export function installTextFocus(api: ExcalidrawImperativeAPI): {
  edit: (id: string) => void;
  dispose: () => void;
} {
  const phone = window.matchMedia("(max-width: 699px)");
  const viewport = window.visualViewport;
  let editor: HTMLTextAreaElement | null = null;
  let original = "";
  let camera: Pick<ReturnType<typeof api.getAppState>, "scrollX" | "scrollY" | "zoom"> | null = null;
  let frame = 0;
  let disposed = false;
  const bar = document.createElement("div");
  bar.className = "text-focus-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Text editing");
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  const done = document.createElement("button");
  done.type = "button";
  done.textContent = "Done";
  bar.append(cancel, done);
  // Keep focus in the textarea until its own submit handler runs.
  bar.addEventListener("pointerdown", (event) => event.preventDefault());
  const submit = (revert: boolean) => {
    if (!editor) return;
    if (revert) {
      editor.value = original;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
    );
  };
  cancel.addEventListener("click", () => submit(true));
  done.addEventListener("click", () => submit(false));

  const restore = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    editor = null;
    bar.remove();
    document.body.classList.remove("editing-label");
    if (camera && !api.isDestroyed) api.updateScene({ appState: camera, captureUpdate: "NEVER" });
    camera = null;
  };
  const position = () => {
    frame = 0;
    if (!editor || !camera || api.isDestroyed) return;
    const state = api.getAppState();
    const text = state.editingTextElement;
    if (!text) return;
    const vv = viewport;
    const left = vv?.offsetLeft ?? 0;
    const top = vv?.offsetTop ?? 0;
    const width = vv?.width ?? window.innerWidth;
    const height = vv?.height ?? window.innerHeight;
    bar.style.left = `${left}px`;
    bar.style.top = `${top + height - 56}px`;
    bar.style.width = `${width}px`;
    // Keep normal-sized text readable, but avoid zooming out a closer view.
    const zoom = Math.min(
      4,
      Math.max(
        camera.zoom.value,
        Math.min(28 / Math.max(1, text.fontSize), (width - 48) / Math.max(1, text.width)),
        18 / Math.max(1, text.fontSize),
      ),
    );
    const targetX = left + width / 2;
    const targetY = top + Math.max(50, (height - 56) * 0.38);
    const scrollX = (targetX - state.offsetLeft) / zoom - (text.x + text.width / 2);
    const scrollY = (targetY - state.offsetTop) / zoom - (text.y + text.height / 2);
    if (
      Math.abs(state.scrollX - scrollX) > 0.5 ||
      Math.abs(state.scrollY - scrollY) > 0.5 ||
      Math.abs(state.zoom.value - zoom) > 0.001
    ) {
      api.updateScene({
        appState: { scrollX, scrollY, zoom: { value: zoom as typeof state.zoom.value } },
        captureUpdate: "NEVER",
      });
    }
  };
  const schedulePosition = () => {
    if (editor && !frame) frame = requestAnimationFrame(position);
  };
  const reconcile = () => {
    if (disposed) return;
    const next = phone.matches
      ? document.querySelector<HTMLTextAreaElement>(".excalidraw textarea.excalidraw-wysiwyg")
      : null;
    if (next === editor) return;
    if (editor) restore();
    if (!next || api.isDestroyed) return;
    editor = next;
    original = next.value;
    const state = api.getAppState();
    camera = { scrollX: state.scrollX, scrollY: state.scrollY, zoom: state.zoom };
    document.body.classList.add("editing-label");
    document.body.append(bar);
    schedulePosition();
  };
  const observer = new MutationObserver(reconcile);
  observer.observe(document.body, { childList: true, subtree: true });
  viewport?.addEventListener("resize", schedulePosition);
  viewport?.addEventListener("scroll", schedulePosition);
  window.addEventListener("resize", schedulePosition);
  phone.addEventListener("change", reconcile);
  reconcile();

  return {
    edit(id) {
      if (!phone.matches || api.isDestroyed || editor) return;
      const state = api.getAppState();
      const selected = Object.keys(state.selectedElementIds).filter((key) => state.selectedElementIds[key]);
      const element = api.getSceneElements().find((item) => item.id === id);
      if (
        selected.length !== 1 ||
        selected[0] !== id ||
        !element ||
        !["text", "rectangle", "ellipse", "diamond", "arrow"].includes(element.type)
      )
        return;
      const canvas = document.querySelector<HTMLCanvasElement>(
        ".excalidraw canvas.interactive, .excalidraw canvas:last-of-type:not(.static)",
      );
      canvas?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
      );
    },
    dispose() {
      disposed = true;
      observer.disconnect();
      viewport?.removeEventListener("resize", schedulePosition);
      viewport?.removeEventListener("scroll", schedulePosition);
      window.removeEventListener("resize", schedulePosition);
      phone.removeEventListener("change", reconcile);
      restore();
    },
  };
}
