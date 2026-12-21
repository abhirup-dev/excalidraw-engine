import { nativeToolbar } from "../client/native-bridge";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ExcalidrawImperativeAPI as API } from "@excalidraw/excalidraw/types";
import { gestures, isPhone } from "./phone-gestures";
import { installTextFocus } from "./text-focus";
import "./phone.css";

const icons = {
  canvas: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM8 4v16m0-10h13",
  draw: "M4 16 16 4q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4",
  comments: "M6 4h12q3 0 3 3v8q0 3-3 3h-7l-6 4v-4q-2 0-2-3V7q0-3 3-3ZM8 9h8m-8 4h5",
  fit: "M3 9V4h6m6 0h6v5m0 6v5h-6m-6 0H3v-5M8 9h8v6H8Z",
  close: "M6 6l12 12M18 6 6 18",
  text: "M4 8V5h16v3M12 5v14m-4 0h8",
  style: "M5 3h14v9H5zM9 12v6a3 3 0 0 0 6 0v-6M9 3v5M14 3v3",
  rectangle: "M6 4h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V6q0-2 2-2Z",
  ellipse: "M21 12a9 8 0 1 1-18 0 9 8 0 1 1 18 0",
  diamond: "m12 2 10 10-10 10L2 12Z",
  arrow: "M4 20 20 4M8 4h12v12",
  line: "M4 20 20 4",
  freedraw: "M3 17C15-12 11 24 6 19S18 3 16 13s3 2 5-2",
  eraser: "m4 12 9-9 8 8-9 9H9l-5-5q-2-1 0-3M8 8l9 9M9 20h12",
  more: "M5 12h.5M12 12h.5M19 12h.5",
  undo: "M4 10h10c9 0 9 10 0 10H9M9 5l-5 5 5 5",
  redo: "M20 10H10c-9 0-9 10 0 10h5M15 5l5 5-5 5",
  select: "M5 3l15 10-7 1-4 7z",
};
type Key = keyof typeof icons;
function icon(name: Key) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={icons[name]} strokeWidth={name === "more" ? 4 : 1.8} />
    </svg>
  );
}
const tools = {
  rectangle: "Box",
  ellipse: "Ellipse",
  diamond: "Diamond",
  arrow: "Arrow",
  line: "Line",
  text: "Text",
  freedraw: "Pen",
  eraser: "Eraser",
  selection: "Select",
};
const colors = ["#ffec99", "#d0bfff", "#a5d8ff", "#b2f2bb", "#ffc9c9", "transparent"];

type Panel = "draw" | "style" | "menu" | null;
function selection(api: API) {
  const s = api.getAppState();
  return Object.keys(s.selectedElementIds).filter((id) => s.selectedElementIds[id]);
}
export function PhoneDock({
  locked,
  registerBack,
  api,
  fit,
  comment,
}: {
  locked: boolean;
  registerBack: (handler: () => boolean) => () => void;
  api: API;
  fit: () => void;
  comment: (id?: string) => void;
}) {
  const [state, setState] = useState({ ids: [] as string[], tool: "hand", type: "" });
  const [panel, setPanel] = useState<Panel>(null);
  const [classic, setClassic] = useState(false);
  const [sheet, setSheet] = useState(false);
  const taps = useRef<ReturnType<typeof gestures> | null>(null);
  const focus = useRef<ReturnType<typeof installTextFocus> | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null),
    suppress = useRef(0);
  useEffect(() => {
    focus.current = installTextFocus(api);
    taps.current = gestures(api, comment);
    let priorSelection: string[] = [];
    const visibility = (e: Event) => {
      const visible = (e as CustomEvent<boolean>).detail;
      setSheet(visible);
      if (isPhone.matches && !api.isDestroyed && !document.body.classList.contains("classic-editor")) {
        if (visible) {
          priorSelection = selection(api);
          if (priorSelection.length) api.selection.clear();
        } else if (priorSelection.length) {
          const ids = api
            .getSceneElements()
            .filter((el) => priorSelection.includes(el.id))
            .map((el) => el.id);
          if (ids.length)
            api.updateScene({
              appState: { selectedElementIds: Object.fromEntries(ids.map((id) => [id, true as const])) },
              captureUpdate: "NEVER",
            });
          priorSelection = [];
        }
      }
      setPanel(null);
    };
    window.addEventListener("agent-comments-visibility", visibility);
    function adapt() {
      if (!api.isDestroyed && !api.getAppState().viewModeEnabled) api.setActiveTool({ type: isPhone.matches ? "hand" : "selection" });
      setPanel(null);
      setClassic(false);
    }
    isPhone.addEventListener("change", adapt);
    if (isPhone.matches) adapt();
    let signature = "";
    const update = () => {
      const ids = selection(api),
        tool = api.getAppState().activeTool.type;
      const next = JSON.stringify([ids, tool]);
      if (signature === next) return;
      signature = next;
      const type = ids.length === 1 ? (api.getSceneElements().find((e) => e.id === ids[0])?.type ?? "") : "";
      setState({ ids, tool, type });
    };
    const unsub = api.onChange(update);
    update();
    return () => {
      taps.current?.dispose();
      unsub();
      focus.current?.dispose();
      window.removeEventListener("agent-comments-visibility", visibility);
      isPhone.removeEventListener("change", adapt);
      document.body.classList.remove("classic-editor");
    };
  }, [api]);
  useEffect(() => {
    document.body.classList.toggle("classic-editor", classic);
  }, [classic]);
  useLayoutEffect(
    () =>
      registerBack(() => {
        if (api.isDestroyed) return false;
        if (panel) {
          setPanel(null);
          return true;
        }
        if (taps.current?.cancelTap()) return true;
        const current = api.getAppState();
        const text = document.querySelector<HTMLTextAreaElement>("#editor textarea.excalidraw-wysiwyg");
        if (text || current.multiElement || current.editingGroupId) {
          // Escape commits through the editor's own text/line transaction.
          const target = text ?? document.querySelector("#editor canvas.interactive") ?? document;
          target.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
          );
          return true;
        }
        for (const key of ["contextMenu", "openPopup", "openDialog", "openMenu", "openSidebar"] as const) {
          if (!current[key]) continue;
          api.updateScene({
            appState: { [key]: null } as Pick<typeof current, typeof key>,
            captureUpdate: "NEVER",
          });
          return true;
        }
        if (classic) {
          returnToDock();
          return true;
        }
        if (
          selection(api).length ||
          !["selection", "hand"].includes(current.activeTool.type) ||
          (isPhone.matches && current.activeTool.type !== "hand")
        ) {
          api.selection.clear();
          api.setActiveTool({ type: isPhone.matches ? "hand" : "selection" });
          return true;
        }
        return false;
      }),
    [registerBack, api, panel, classic],
  );
  function returnToDock() {
    setClassic(false);
    if (!selection(api).length) canvas();
  }
  function canvas() {
    setPanel(null);
    api.selection.clear();
    api.setActiveTool({ type: "hand" });
  }
  function open(id?: string) {
    setPanel(null);
    comment(id);
  }
  function toggle(next: Panel) {
    setPanel((old) => (old === next ? null : next));
  }
  function button(
    k: Key,
    label: string,
    fn: () => void,
    active = false,
    aria = label,
    extra?: { expanded?: boolean; pressed?: boolean; popup?: "dialog" },
  ) {
    return (
      <button
        type="button"
        key={label}
        className={active ? "active" : ""}
        aria-label={aria}
        aria-expanded={extra?.expanded}
        aria-pressed={extra?.pressed}
        aria-haspopup={extra?.popup}
        onClick={fn}
      >
        {icon(k)}
        <span>{label}</span>
      </button>
    );
  }
  const selected = state.ids.length > 0,
    editable = ["rectangle", "ellipse", "diamond", "arrow", "text"].includes(state.type);
  const selectedElements = selected ? api.getSceneElements().filter((e) => state.ids.includes(e.id)) : [];
  const isStrokeOnly = (type: string) => type === "text" || type === "arrow" || type === "line" || type === "freedraw";
  const allStrokeOnly = selectedElements.length > 0 && selectedElements.every((e) => isStrokeOnly(e.type));
  const paletteColors = allStrokeOnly ? colors.filter((c) => c !== "transparent") : colors;
  const currentColors = new Set(
    selectedElements.map((e) => (isStrokeOnly(e.type) ? e.strokeColor : e.backgroundColor)),
  );
  const activeColor = currentColors.size === 1 ? [...currentColors][0] : undefined;
  function history(redo = false) {
    document
      .querySelector<HTMLButtonElement>(
        '#editor .App-bottom-bar button[aria-label="' + (redo ? "Redo" : "Undo") + '"]',
      )
      ?.click();
  }
  function style(c: string) {
    const elements = api.getSceneElements().filter((e) => state.ids.includes(e.id));
    for (const e of elements)
      if (isStrokeOnly(e.type)) {
        if (c !== "transparent") api.mutateElement(e, { strokeColor: c });
      } else {
        api.mutateElement(e, { backgroundColor: c, fillStyle: "solid" });
      }
    setPanel(null);
  }
  if (nativeToolbar || sheet || locked) return null;
  return (
    <div className="phone-ui">
      <button
        type="button"
        className="phone-overflow"
        aria-label={classic ? "Return to dock" : "Board options"}
        aria-expanded={!classic ? panel === "menu" : undefined}
        onClick={() => (classic ? returnToDock() : toggle("menu"))}
      >
        {icon(classic ? "close" : "more")}
      </button>
      {!classic && (
        <>
          {panel && (
            <>
              <button
                type="button"
                className="veil"
                aria-label="Dismiss tools"
                onClick={() => setPanel(null)}
              />
              <section className="phone-palette" data-panel={panel} aria-labelledby="phone-palette-title">
                <div className="palette-title">
                  <strong id="phone-palette-title">
                    {panel === "draw" ? "Draw" : panel === "style" ? "Colour" : "Board options"}
                  </strong>
                  <button type="button" aria-label="Close tools" onClick={() => setPanel(null)}>
                    {icon("close")}
                  </button>
                </div>
                {panel === "draw" && (
                  <div className="choices">
                    {(Object.keys(tools) as (keyof typeof tools)[]).map((k) =>
                      button(
                        k === "selection" ? "select" : k,
                        tools[k],
                        () => {
                          api.setActiveTool({ type: k });
                          setPanel(null);
                        },
                        state.tool === k,
                        tools[k],
                        { pressed: state.tool === k },
                      ),
                    )}
                  </div>
                )}
                {panel === "style" && (
                  <div className="colors" data-count={paletteColors.length}>
                    {paletteColors.map((c) => {
                      const label =
                        c === "#ffec99"
                          ? "Yellow"
                          : c === "#d0bfff"
                            ? "Violet"
                            : c === "#a5d8ff"
                              ? "Blue"
                              : c === "#b2f2bb"
                                ? "Green"
                                : c === "#ffc9c9"
                                  ? "Pink"
                                  : "Clear fill";
                      const isSelected = activeColor === c;
                      return (
                        <button
                          type="button"
                          key={c}
                          className={isSelected ? "active" : ""}
                          aria-label={label}
                          aria-pressed={isSelected}
                          style={{ backgroundColor: c }}
                          onClick={() => style(c)}
                        >
                          {c === "transparent" ? icon("close") : null}
                        </button>
                      );
                    })}
                  </div>
                )}
                {panel === "menu" && (
                  <div className="choices">
                    {button("undo", "Undo", () => history())}
                    {button("redo", "Redo", () => history(true))}
                    {button("fit", "Fit", () => {
                      fit();
                      setPanel(null);
                    })}
                  </div>
                )}
                <button
                  type="button"
                  className="advanced"
                  onClick={() => {
                    setPanel(null);
                    setClassic(true);
                    api.setActiveTool({ type: "selection" }, { keepSelection: true });
                  }}
                >
                  Full Excalidraw tools
                </button>
              </section>
            </>
          )}
          <nav
            className="phone-dock"
            aria-label="Board controls"
            onPointerDown={(e) => {
              drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
              (e.target as Element).setPointerCapture(e.pointerId);
            }}
            onPointerCancel={(e) => {
              if (drag.current?.id === e.pointerId) drag.current = null;
            }}
            onPointerUp={(e) => {
              const d = drag.current;
              if (!d || d.id !== e.pointerId) return;
              drag.current = null;
              if (d.y - e.clientY > 32 && d.y - e.clientY > Math.abs(d.x - e.clientX)) {
                suppress.current = performance.now() + 350;
                open(selected ? state.ids[0] : undefined);
              }
            }}
            onClickCapture={(e) => {
              if (e.detail && performance.now() < suppress.current) {
                e.stopPropagation();
                e.preventDefault();
              }
            }}
          >
            {selected ? (
              <>
                {button("close", "Close", canvas)}
                {editable
                  ? button("text", "Edit text", () => focus.current?.edit(state.ids[0]), !panel)
                  : button("draw", "Draw", () => toggle("draw"), panel === "draw", "Draw", {
                      expanded: panel === "draw",
                    })}
                {button("style", "Style", () => toggle("style"), panel === "style", "Style", {
                  expanded: panel === "style",
                })}
                {button(
                  "comments",
                  "Comment",
                  () => open(state.ids.length === 1 ? state.ids[0] : undefined),
                  false,
                  "Comments",
                )}
              </>
            ) : (
              <>
                {button("canvas", "Canvas", canvas, state.tool === "hand" && !panel, "Canvas", {
                  pressed: state.tool === "hand" && !panel,
                })}
                {button(
                  "draw",
                  tools[state.tool as keyof typeof tools] ?? "Draw",
                  () => toggle("draw"),
                  panel === "draw" || state.tool !== "hand",
                  "Draw",
                  { expanded: panel === "draw" },
                )}
                {button("comments", "Comments", () => open())}
                {button("fit", "Fit", fit, false, "Fit drawing")}
              </>
            )}
          </nav>
        </>
      )}
    </div>
  );
}
