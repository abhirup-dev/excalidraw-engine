import { getSceneVersion, getVisibleSceneBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI, Offsets, Zoom } from "@excalidraw/excalidraw/types";
import React from "react";
import { contents, destination, type Section, sectionAtViewport } from "../client/contents";
import "./contents.css";
import { nativeToolbar, registerSections } from "../client/native-bridge";

type Props = {
  board: string;
  api: ExcalidrawImperativeAPI;
  register: (back: () => boolean, reset: () => void) => () => void;
  fit: () => void;
  /** Insets of the UI covering the canvas right now. */
  offsets: () => Offsets;
};

const NAV_ANIMATION_MS = 260;
const NAV_SETTLE_PAD_MS = 80;
const HISTORY_LIMIT = 40;

const sameSection = (s: Section, o: Section) =>
  s.id === o.id &&
  s.title === o.title &&
  s.frame === o.frame &&
  s.bounds.x === o.bounds.x &&
  s.bounds.y === o.bounds.y &&
  s.bounds.width === o.bounds.width &&
  s.bounds.height === o.bounds.height;

export function Contents({ board, api, register, fit, offsets }: Props) {
  const [sections, setSections] = React.useState(() => contents(api.getSceneElements()));
  const [active, setActive] = React.useState("");
  const sectionsRef = React.useRef<Section[]>(sections);
  const activeRef = React.useRef("");
  const lastVersionRef = React.useRef(-1);
  const lastElementsRef = React.useRef<readonly unknown[] | null>(null);
  const navUntilRef = React.useRef(0);
  const history = React.useRef<string[]>([]);

  const commitActive = React.useCallback((next: string) => {
    if (activeRef.current === next) return;
    activeRef.current = next;
    setActive(next);
  }, []);

  const syncViewport = React.useCallback(
    (scrollX?: number, scrollY?: number, zoom?: Zoom) => {
      if (performance.now() < navUntilRef.current) return;
      navUntilRef.current = 0;
      const list = sectionsRef.current;
      if (!list.length) return commitActive("");
      const state = api.getAppState();
      const view = getVisibleSceneBounds(
        scrollX !== undefined && scrollY !== undefined && zoom !== undefined
          ? { ...state, scrollX, scrollY, zoom }
          : state,
      );
      commitActive(sectionAtViewport(list, view));
    },
    [api, commitActive],
  );

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelGuard = () => {
      navUntilRef.current = 0;
    };
    const refresh = () => {
      const elements = api.getSceneElements();
      const version = getSceneVersion(elements);
      if (elements === lastElementsRef.current && version === lastVersionRef.current) return;
      lastElementsRef.current = elements;
      lastVersionRef.current = version;
      const next = contents(elements);
      sectionsRef.current = next;
      setSections((old) => (old.length === next.length && old.every((s, i) => sameSection(s, next[i])) ? old : next));
      if (activeRef.current && !next.some((s) => s.id === activeRef.current)) commitActive("");
      else if (activeRef.current) syncViewport();
    };
    lastVersionRef.current = -1;
    refresh();
    const offChange = api.onChange(() => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 180);
    });
    const offScroll = api.onScrollChange(syncViewport);
    const offPointerDown = api.onPointerDown(cancelGuard);
    window.addEventListener("wheel", cancelGuard, { passive: true, capture: true });
    return () => {
      offChange();
      offScroll();
      offPointerDown();
      window.removeEventListener("wheel", cancelGuard, { capture: true });
      clearTimeout(timer);
    };
  }, [api, commitActive, syncViewport]);

  const go = React.useCallback(
    (id: string, remember = true) => {
      const target = id ? destination(api.getSceneElements(), id) : undefined;
      if (id && !target) return false;
      if (remember && activeRef.current !== id) {
        history.current.push(activeRef.current);
        if (history.current.length > HISTORY_LIMIT) history.current.shift();
      }
      commitActive(id);
      if (!target) {
        navUntilRef.current = performance.now() + NAV_SETTLE_PAD_MS;
        fit();
        return true;
      }
      const duration = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : NAV_ANIMATION_MS;
      navUntilRef.current = performance.now() + duration + NAV_SETTLE_PAD_MS;
      api.setViewport({
        target,
        fit: "scale-down",
        animation: duration ? { duration } : false,
        offsets: offsets(),
      });
      return true;
    },
    [api, commitActive, fit, offsets],
  );

  React.useEffect(
    () =>
      register(
        () => {
          while (history.current.length) if (go(history.current.pop()!, false)) return true;
          return false;
        },
        () => {
          history.current = [];
          navUntilRef.current = performance.now() + NAV_SETTLE_PAD_MS;
          commitActive("");
        },
      ),
    [register, go, commitActive],
  );

  React.useEffect(() => registerSections(sections, go), [sections, go]);
  if (nativeToolbar) return null;
  if (!sections.length) return <strong>{board}</strong>;
  const selected = sections.find((s) => s.id === active);
  return (
    <label className="contents" title={selected?.title ?? board}>
      <strong aria-hidden="true">{selected?.title ?? "Contents"}</strong>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m7 10 5 5 5-5" />
      </svg>
      <select aria-label="Table of contents" value={active} onChange={(e) => go(e.target.value)}>
        <option value="">Whole board · {board}</option>
        {sections.map((s) => (
          <option value={s.id} key={s.id}>
            {s.title}
          </option>
        ))}
      </select>
    </label>
  );
}
