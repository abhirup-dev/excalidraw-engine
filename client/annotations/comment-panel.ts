/// <reference lib="dom" />

import { nativeComments, nativePanel } from "./native-panel";
import css from "./comment-panel.css" with { type: "text" };
import type { Message, Thread } from "./model";
export type { Thread } from "./model";
export type State = {
  threads: Thread[];
  active: string | null;
  composing: boolean;
  targets: { id: string; label: string }[];
  visible: boolean;
  picking: boolean;
  changing: boolean;
  layer: boolean;
  status: "" | "connecting" | "offline";
};
export type Actions = {
  previous(): void;
  undoJump(): boolean;
  close(): void;
  newThread(): void;
  toggleLayer(): void;
  reattach(id: string): void;
  copy(): void;
  select(id: string | null): void;
  focus(ids: string[]): void;
  pick(): void;
  cancelPick(): void;
  submit(text: string, links: string[]): boolean;
  edit(messageId: string, text: string, links: string[]): boolean;
  remove(messageId: string): void;
  resolve(id: string): void;
  label(id: string): string;
  resized(): void;
};
type Snap = "peek" | "half" | "full";
const paths = {
  copy: "M9 9h12v12H9zM5 15H3V3h12v2",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M6 18L18 6",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l2-2",
  target:
    "M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4m0 6v4a1 1 0 0 1-1 1h-4m-6 0H5a1 1 0 0 1-1-1v-4M9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0",
  check: "M4 12l5 5L20 6",
  reopen: "M3 4v6h6M3 10a9 9 0 1 1 1 7",
  edit: "M4 16L16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  search: "M3 10a7 7 0 1 0 14 0 7 7 0 0 0-14 0m12 5 6 6",
  down: "M6 9l6 6 6-6",
  right: "M9 6l6 6-6 6",
  back: "M15 6l-6 6 6 6",
  comment: "M7 18l-4 3V6q0-3 3-3h12q3 0 3 3v9q0 3-3 3zM8 9h8m-8 4h5",
  eye: "M2 12Q12-4 22 12Q12 28 2 12ZM9 12a3 3 0 1 0 6 0 3 3 0 0 0-6 0",
  hidden: "M3 3l18 18M9 5q7-2 13 7l-3 4M5 8l-3 4q6 9 14 7",
};
function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
type Icon = keyof typeof paths;
function icon(name: Icon) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  node.setAttribute("viewBox", "0 0 24 24");
  node.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(node.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  node.append(path);
  return node;
}
function button(title: string, run: () => void, name?: Icon, caption = "", cls = "") {
  const node = element("button", [cls, name && !caption ? "icon" : ""].filter(Boolean).join(" "), caption);
  node.type = "button";
  node.title = title;
  node.setAttribute("aria-label", title);
  if (name) node.prepend(icon(name));
  node.onclick = run;
  return node;
}

export function createPanel(root: ShadowRoot, actions: Actions) {
  if (nativeComments) return nativePanel(actions);
  const style = element("style", "", css);
  const panel = element("aside", "comments");
  panel.hidden = true;
  panel.setAttribute("aria-label", "Comments");
  const handle = element("button", "handle");
  handle.type = "button";
  const header = element("div", "row head");
  const status = element("div", "row status");
  status.setAttribute("role", "status");
  status.hidden = true;
  const toolbar = element("div", "row filters");
  const search = element("input");
  search.placeholder = "Search comments";
  search.type = "search";
  search.setAttribute("aria-label", search.placeholder);
  const field = element("label", "row search");
  field.append(icon("search"), search);
  const filter = element("select");
  filter.setAttribute("aria-label", "Filter comments");
  for (const value of ["Open", "Resolved", "All"]) filter.append(element("option", "", value));
  toolbar.append(field, filter);
  const list = element("div", "list");
  panel.append(handle, header, status, toolbar, list);
  root.append(style, panel);
  const events = new AbortController();
  const mql = matchMedia("(max-width:699px)");
  const phone = () => mql.matches;
  // Bottom sheet detents (px of visible sheet height).
  let snap: Snap = "half";
  let expandedHere = false;
  let live: number | null = null;
  const vv = () => window.visualViewport;
  const viewport = () => vv()?.height ?? innerHeight;
  const detent = (s: Snap) =>
    s === "peek"
      ? 80
      : s === "half"
        ? Math.min(Math.max(372, Math.round(viewport() * 0.52)), viewport() - 80)
        : Math.max(160, viewport() - 56);
  const keyboard = () => (vv() ? Math.max(0, innerHeight - vv()!.height - vv()!.offsetTop) : 0);
  const choosing = () => phone() && (state?.picking || state?.changing);
  function sheetHeight() {
    if (choosing()) return 96;
    return phone() ? (live ?? detent(snap)) : 0;
  }
  function applySheet() {
    panel.classList.toggle("phone", phone());
    panel.classList.toggle("choosing", choosing());
    panel.classList.toggle("peek", phone() && snap === "peek" && live === null);
    panel.style.setProperty("--sheet", sheetHeight() + "px");
    panel.style.setProperty("--kb", keyboard() + "px");
    const labels = { peek: "Show more", half: "Expand", full: "Shrink" };
    handle.title = `Resize sheet. ${labels[snap]}`;
    handle.setAttribute("aria-label", handle.title);
    handle.setAttribute("aria-expanded", String(snap !== "peek"));
  }
  function setSnap(next: Snap) {
    live = null;
    if (next === snap) return applySheet();
    expandedHere = next === "full";
    snap = next;
    applySheet();
    refresh();
    actions.resized();
  }
  let drag: {
    y: number;
    h: number;
    moved: boolean;
    last: number;
    t: number;
    v: number;
  } | null = null;
  let dragged = false;
  function begin(e: PointerEvent) {
    if (
      choosing() ||
      !phone() ||
      e.button !== 0 ||
      (e.target as HTMLElement).closest?.("button:not(.handle),select,input")
    )
      return;
    drag = {
      y: e.clientY,
      h: sheetHeight(),
      moved: false,
      last: e.clientY,
      t: e.timeStamp,
      v: 0,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientY - drag.y) < 6) return;
    drag.moved = true;
    panel.classList.add("dragging");
    const dt = Math.max(1, e.timeStamp - drag.t);
    drag.v = (e.clientY - drag.last) / dt;
    drag.last = e.clientY;
    drag.t = e.timeStamp;
    live = Math.min(detent("full"), Math.max(detent("peek"), drag.h + drag.y - e.clientY));
    applySheet();
  }
  function end(e: PointerEvent) {
    if (!drag) return;
    const { moved, v } = drag;
    drag = null;
    panel.classList.remove("dragging");
    if (!moved) {
      // A tap on the header (not the handle button, which clicks itself) opens a peeking sheet.
      if (e.type === "pointerup" && snap === "peek" && e.currentTarget !== handle) setSnap("half");
      return;
    }
    dragged = true;
    setTimeout(() => (dragged = false), 0);
    const at = (live ?? detent(snap)) - v * 160;
    const order: Snap[] = ["peek", "half", "full"];
    setSnap(order.reduce((a, b) => (Math.abs(detent(b) - at) < Math.abs(detent(a) - at) ? b : a)));
  }
  for (const node of [handle, header]) {
    node.onpointerdown = begin;
    node.onpointermove = move;
    node.onpointerup = end;
    node.onpointercancel = end;
  }
  handle.onclick = () => {
    if (dragged) return;
    setSnap(snap === "peek" ? "half" : snap === "half" ? "full" : "half");
  };
  handle.onkeydown = (e) => {
    const order: Snap[] = ["peek", "half", "full"];
    const i = order.indexOf(snap) + (e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0);
    if (i === order.indexOf(snap) || i < 0 || i > 2) return;
    e.preventDefault();
    setSnap(order[i]);
  };
  function viewportChanged() {
    applySheet();
    if (phone() && root.activeElement?.tagName === "TEXTAREA")
      root.activeElement.closest(".composer")?.scrollIntoView({ block: "nearest" });
    if (state?.visible && phone()) actions.resized();
  }
  vv()?.addEventListener("resize", viewportChanged, { signal: events.signal });
  vv()?.addEventListener("scroll", viewportChanged, { signal: events.signal });
  mql.addEventListener(
    "change",
    () => {
      applySheet();
      if (state) refresh();
    },
    { signal: events.signal },
  );
  panel.addEventListener(
    "focusin",
    (e) => {
      if (phone() && snap === "peek" && (e.target as HTMLElement).tagName === "TEXTAREA") setSnap("half");
    },
    { signal: events.signal },
  );
  let state: State;
  let editing: Message | null = null;
  let deleting: string | null = null;
  let pickedDraft: string | null = null;
  const drafts = new Map<string, { text: string; links: string[] }>();
  function draftKey() {
    if (editing) return `edit:${editing.id}`;
    return state.composing ? "new" : `reply:${state.active}`;
  }
  function jump(id: string, label = actions.label(id)) {
    return button(
      `Show ${label}`,
      () => {
        if (phone() && snap === "full") {
          snap = "half";
          applySheet();
        }
        actions.focus([id]);
      },
      "target",
      label,
      "chip",
    );
  }
  function cancel() {
    if (editing) {
      drafts.delete(draftKey());
      editing = null;
      refresh();
    } else actions.select(null);
  }
  function composer() {
    const key = draftKey();
    const draft = drafts.get(key) ?? {
      text: editing?.text ?? "",
      links: [...(editing?.links ?? [])],
    };
    drafts.set(key, draft);
    const form = element("div", "composer");
    const input = element("textarea");
    input.dataset.key = key;
    input.rows = 2;
    input.placeholder = state.composing ? "Add a comment…" : "Reply…";
    input.setAttribute("aria-label", editing ? "Edit comment" : input.placeholder);
    input.value = draft.text;
    const controls = element("div", "row controls");
    const picking = state.picking && pickedDraft === key;
    const attach = button(
      picking ? "Cancel picking" : "Link a canvas element",
      () => {
        pickedDraft = key;
        actions.pick();
      },
      "link",
      picking ? (phone() ? "Cancel link" : "Picking…") : "Link",
      picking ? "on attach" : "text attach",
    );
    if (phone() || !state.composing || state.targets.length) controls.append(attach);
    if (editing || state.composing) controls.append(button("Cancel", cancel, undefined, "Cancel", "text"));
    const caption = editing ? "Save" : state.composing ? "Comment" : "Reply";
    function send() {
      const text = input.value.trim();
      if (!text || state.picking || state.status || (state.composing && !state.targets.length)) return;
      const message = editing;
      drafts.delete(key);
      editing = null;
      const saved = message ? actions.edit(message.id, text, draft.links) : actions.submit(text, draft.links);
      if (!saved) {
        drafts.set(key, draft);
        editing = message;
        refresh(true);
      }
    }
    const submit = button(
      window.submitReview ? caption : `${caption} (⌘ Enter)`,
      send,
      undefined,
      caption,
      "primary",
    );
    controls.append(submit);
    function sync() {
      draft.text = input.value;
      submit.disabled =
        !draft.text.trim() || state.picking || !!state.status || (state.composing && !state.targets.length);
      input.style.height = "auto";
      input.style.height = `${Math.max(input.scrollHeight, 50)}px`;
    }
    input.oninput = sync;
    input.onkeydown = (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        e.preventDefault();
        send();
      }
    };
    form.append(input);
    const links = element("div", "row links");
    for (const id of draft.links) {
      const pair = element("div", "row pair");
      pair.append(
        jump(id),
        button(
          `Unlink ${actions.label(id)}`,
          () => {
            draft.links = draft.links.filter((item) => item !== id);
            refresh(true);
          },
          "close",
        ),
      );
      links.append(pair);
    }
    if (links.childElementCount) form.append(links);
    if (picking)
      form.append(
        element(
          "div",
          "hint",
          phone() ? "Tap a component to link it." : "Click an element on the canvas. Esc to cancel.",
        ),
      );
    form.append(controls);
    sync();
    return form;
  }
  function messageView(m: Message) {
    if (m.id === editing?.id) return composer();
    const box = element("div", "message");
    const meta = element("div", "row meta");
    const when = new Date(m.created);
    const time = element(
      "span",
      "time",
      when.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }) + (m.edited ? " · edited" : ""),
    );
    time.title = when.toLocaleString();
    const author = element("strong", "", m.author?.tailscale ?? m.author?.name ?? (window.submitReview ? "Reviewer" : "You"));
    author.title = author.textContent ?? "";
    meta.append(
      author,
      time,
      button(
        "Edit comment",
        () => {
          editing = m;
          deleting = null;
          refresh(true);
        },
        "edit",
      ),
      button(
        "Delete comment",
        () => {
          deleting = m.id;
          refresh();
        },
        "trash",
      ),
    );
    box.append(meta, element("div", "body", m.text));
    if (m.links.length) {
      const links = element("div", "row links");
      for (const id of m.links) links.append(jump(id));
      box.append(links);
    }
    if (deleting === m.id) {
      const confirm = element("div", "row confirm", "Delete comment?");
      confirm.append(
        button(
          "Cancel",
          () => {
            deleting = null;
            refresh();
          },
          undefined,
          "Cancel",
          "text",
        ),
        button(
          "Confirm deletion",
          () => {
            deleting = null;
            actions.remove(m.id);
          },
          undefined,
          "Delete",
          "danger",
        ),
      );
      box.append(confirm);
    }
    return box;
  }
  function phoneRow(t: Thread) {
    const row = button("Open thread", () => actions.select(t.id), undefined, "", "row-item");
    const replies = t.messages.length - 1;
    const info = [
      t.resolved ? "Resolved" : "",
      replies > 0 ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "",
    ].filter(Boolean);
    row.append(
      element("strong", "", t.ids.map((id) => actions.label(id)).join(", ") || "Canvas"),
      element("span", "body", t.messages[0]?.text),
      element("span", "time", info.join(" · ")),
    );
    row.append(icon("right"));
    return row;
  }
  function threadView(t: Thread) {
    const open = t.id === state.active && !state.composing;
    if (phone() && !open) return phoneRow(t);
    const card = element("article", open ? "expanded" : "");
    const row = element("div", "row subject");
    const label = t.ids.map((id) => actions.label(id)).join(", ") || "Canvas";
    const single = phone() && open;
    const toggle = () => actions.select(open ? null : t.id);
    const expand = button(label, toggle, open ? "down" : "right", "", "title");
    expand.append(element("span", "", label));
    expand.setAttribute("aria-expanded", String(open));
    row.append(expand);
    if (t.ids.length) row.append(button("Show on canvas", () => actions.focus(t.ids), "target"));
    const status = t.resolved ? "Reopen" : "Resolve";
    row.append(
      button(
        status,
        () => actions.resolve(t.id),
        t.resolved ? "reopen" : "check",
        open ? status : "",
        open ? "tonal resolve" : "",
      ),
    );
    if (!single) card.append(row);
    if (open) {
      {
        const links = element("div", "row links");
        for (const id of t.ids) links.append(jump(id));
        links.append(
          button("Change targets", () => actions.reattach(t.id), "edit", "Change targets", "text"),
        );
        links.classList.add("targets");
        card.append(links);
      }
      const messages = single ? element("div", "discussion") : card;
      if (single) {
        card.classList.add("thread");
        card.append(messages);
      }
      for (const m of t.messages) messages.append(messageView(m));
      if (!editing && !t.resolved) card.append(composer());
    } else {
      const preview = button("Open thread", toggle, undefined, "", "preview");
      const replies = t.messages.length - 1;
      const info = [
        t.resolved ? "Resolved" : "",
        replies > 0 ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "",
        new Date(t.created).toLocaleDateString(),
      ].filter(Boolean);
      preview.append(element("span", "body", t.messages[0]?.text), element("span", "time", info.join(" · ")));
      card.append(preview);
    }
    return card;
  }
  function matches(t: Thread) {
    if (filter.value !== "All" && t.resolved !== (filter.value === "Resolved")) return false;
    const query = search.value.trim().toLowerCase();
    return (
      !query ||
      [
        ...t.ids.map((id) => actions.label(id)),
        ...t.messages.flatMap((m) => [m.text, ...m.links.map((id) => actions.label(id))]),
      ].some((s) => s.toLowerCase().includes(query))
    );
  }
  function refresh(focus = false, reveal = false) {
    const prev = root.activeElement;
    const old = prev?.tagName === "TEXTAREA" ? (prev as HTMLTextAreaElement) : null;
    const top = reveal ? 0 : list.scrollTop;
    const previousScroll = reveal ? 0 : (list.querySelector(".discussion")?.scrollTop ?? 0);
    const layer = button(
      state.layer ? "Hide comment pins" : "Show comment pins",
      actions.toggleLayer,
      state.layer ? "eye" : "hidden",
    );
    layer.setAttribute("aria-pressed", String(state.layer));
    const mobile = phone();
    const current = state.threads.find((t) => t.id === state.active);
    applySheet();
    status.hidden = !state.status;
    status.replaceChildren(
      state.status
        ? element(
            "span",
            "",
            state.status === "connecting"
              ? "Connecting… you can write, sending is on hold."
              : "Offline. Sending is on hold until you reconnect.",
          )
        : "",
    );
    if (choosing()) {
      const prompt = element("div", "pick-prompt");
      prompt.append(
        element("h2", "", state.picking ? "Link a component" : "Change targets"),
        element(
          "span",
          "hint",
          state.picking ? "Tap a shape to link it." : "Tap a shape or drag across several.",
        ),
      );
      header.replaceChildren(
        prompt,
        button("Cancel picking", actions.cancelPick, undefined, "Cancel", "tonal"),
      );
      return;
    }
    if (mobile && (state.composing || current)) {
      const title = element("h2", "", state.composing ? "New comment" : "Thread");
      const parts: Node[] = [button("Back in comments", back, "back"), title];
      if (current && !state.composing)
        parts.push(
          button(
            current.resolved ? "Reopen" : "Resolve",
            () => actions.resolve(current.id),
            current.resolved ? "reopen" : "check",
            current.resolved ? "Reopen" : "Resolve",
            "tonal resolve",
          ),
        );
      parts.push(button("Close comments", actions.close, "close"));
      header.replaceChildren(...parts);
    } else
      header.replaceChildren(
        element("h2", "", "Comments"),
        button("Copy discussion for agent", actions.copy, "copy"),
        layer,
        button("New comment", actions.newThread, "plus", "New", "primary"),
        button("Close comments", actions.close, "close"),
      );
    toolbar.hidden = mobile && (snap === "peek" || !!current || state.composing || !state.threads.length);
    list.replaceChildren();
    if (state.composing) {
      const card = element("article", "expanded");
      if (!mobile) card.append(element("strong", "", "New comment"));
      const targets = element("div", "row links targets");
      for (const t of state.targets) targets.append(jump(t.id, t.label));
      if (!targets.childElementCount)
        targets.append(
          element(
            "span",
            "hint",
            mobile
              ? "Tap a shape or drag across several to comment."
              : "Click a shape on the canvas to attach this comment, or drag across several.",
          ),
        );
      if (!mobile && !state.layer) {
        targets.append(button("Enable shape selection", actions.toggleLayer, undefined, "Enable shape selection", "text"));
      }
      card.append(targets, composer());
      list.append(card);
    }
    const threads = state.threads.filter(matches).sort((a, b) => b.created - a.created);
    if (mobile && current && !state.composing) list.append(threadView(current));
    else if (!state.composing || !mobile) for (const t of threads) list.append(threadView(t));
    if (!list.childElementCount) {
      const blank = element("div", "empty");
      const none = !state.threads.length;
      blank.append(icon("comment"), element("strong", "", none ? "No comments yet" : "No matching comments"));
      if (none)
        blank.append(
          element(
            "span",
            "",
            mobile
              ? "Tap a shape or drag across several to comment."
              : "Click a shape on the canvas to attach this comment, or drag across several.",
          ),
        );
      else
        blank.append(
          button(
            "Show all comments",
            () => {
              filter.value = "All";
              search.value = "";
              refresh();
            },
            undefined,
            "Show all comments",
            "tonal",
          ),
        );
      list.append(blank);
    }
    const input = list.querySelector("textarea");
    if (input) {
      input.style.height = "auto";
      input.style.height = `${Math.max(input.scrollHeight, 50)}px`;
      if (focus || old?.dataset.key === input.dataset.key) {
        input.focus({ preventScroll: true });
        if (old && old.dataset.key === input.dataset.key)
          input.setSelectionRange(old.selectionStart, old.selectionEnd);
        else input.setSelectionRange(input.value.length, input.value.length);
      }
    }
    list.scrollTop = top;
    const discussion = list.querySelector(".discussion");
    if (discussion) discussion.scrollTop = focus && !editing ? discussion.scrollHeight : previousScroll;
    const destination = focus ? input?.closest(".composer") : list.querySelector(".expanded");
    if (focus || (reveal && !mobile)) destination?.scrollIntoView?.({ block: "nearest" });
    if (deleting) list.querySelector(".confirm")?.scrollIntoView({ block: "nearest" });
  }
  search.oninput = () => refresh();
  filter.onchange = () => refresh();
  panel.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    back();
  };
  function back() {
    if (state.picking || state.changing) return actions.cancelPick();
    if (deleting) {
      deleting = null;
      return refresh();
    }
    if (editing) {
      // Keep the unsent edit in drafts. Explicit Cancel still discards it.
      editing = null;
      return refresh();
    }
    if (phone() && snap === "full" && expandedHere) return setSnap("half");
    if (actions.undoJump()) return;
    if (state.active || state.composing) return actions.previous();
    if (search.value || filter.value !== "Open") {
      search.value = "";
      filter.value = "Open";
      return refresh();
    }
    if (phone() && snap === "full") return setSnap("half");
    actions.close();
  }
  for (const type of [
    "keyup",
    "keypress",
    "copy",
    "cut",
    "paste",
    "pointerdown",
    "mousedown",
    "wheel",
    "click",
  ])
    panel.addEventListener(type, (e) => e.stopPropagation());
  function render(next: State) {
    const changed = !state?.visible || state.active !== next.active || state.composing !== next.composing;
    const sent = state?.composing && !next.composing && !drafts.has("new");
    const previous = state?.threads.find((t) => t.id === next.active);
    const targeted =
      next.composing &&
      !!next.targets.length &&
      (changed || !state.targets.length || next.targets.some((t, i) => state.targets[i]?.id !== t.id));
    const linked = !!state?.picking && !next.picking && pickedDraft === null;
    const pickingChanged = !!(state?.picking || state?.changing) !== (next.picking || next.changing);
    const opening = !state?.visible && next.visible;
    state = next;
    panel.hidden = !state.visible;
    if (!state.visible) return;
    const snapBefore = snap;
    if (changed) expandedHere = false;
    if (phone()) {
      live = null;
      if (opening || (changed && snap === "peek")) snap = "half";
      if (opening) {
        panel.classList.remove("enter");
        void panel.offsetWidth;
        panel.classList.add("enter");
      }
    }
    const active = state.threads.find((t) => t.id === state.active);
    if (changed || (editing && !active?.messages.some((m) => m.id === editing?.id))) {
      editing = null;
      deleting = null;
    }
    if (active && (changed || sent) && !matches(active)) {
      filter.value = active.resolved ? "Resolved" : "Open";
      search.value = "";
    }
    const replied = active && previous && active.messages.length > previous.messages.length;
    refresh(targeted || !!replied || linked, changed);
    if (phone() && (opening || changed || targeted || pickingChanged || snap !== snapBefore))
      actions.resized();
  }
  return {
    native: false,
    back,
    render,
    phone,
    sheetHeight,
    addLink(id: string) {
      const draft = drafts.get(pickedDraft ?? draftKey());
      if (draft && !draft.links.includes(id)) draft.links.push(id);
      pickedDraft = null;
    },
    destroy() {
      events.abort();
      panel.remove();
      style.remove();
      drafts.clear();
    },
  };
}
