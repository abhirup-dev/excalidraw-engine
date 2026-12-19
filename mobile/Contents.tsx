import React from "react";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { contents, destination } from "../client/contents";
import "./contents.css";

type Props = {
  board: string;
  api: ExcalidrawImperativeAPI;
  register: (back: () => boolean, reset: () => void) => () => void;
  fit: () => void;
};

export function Contents({ board, api, register, fit }: Props) {
  const [sections, setSections] = React.useState(() => contents(api.getSceneElements()));
  const [active, setActive] = React.useState("");
  const history = React.useRef<string[]>([]);
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      const next = contents(api.getSceneElements());
      setSections((old) =>
        old.length === next.length && old.every((s, i) => s.id === next[i].id && s.title === next[i].title)
          ? old
          : next,
      );
      setActive((id) => (next.some((s) => s.id === id) ? id : ""));
    };
    refresh();
    const off = api.onChange(() => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 180);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [api]);
  const go = React.useCallback(
    (id: string, remember = true) => {
      const target = id && destination(api.getSceneElements(), id);
      if (id && !target) return false;
      if (remember && active !== id) {
        history.current.push(active);
        if (history.current.length > 40) history.current.shift();
      }
      setActive(id);
      if (!target) fit();
      else
        api.setViewport({
          target,
          fit: "scale-down",
          animation: matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 260 },
          offsets: { ui: true, left: 16, right: 16, top: 24, bottom: innerWidth < 700 ? 105 : 24 },
        });
      return true;
    },
    [api, active, fit],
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
          setActive("");
        },
      ),
    [register, go],
  );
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
          <option value={s.id} key={s.id}>{s.title}</option>
        ))}
      </select>
    </label>
  );
}
