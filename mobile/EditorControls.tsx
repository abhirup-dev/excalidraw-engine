import { MainMenu } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect } from "react";

// Keep upstream actions, but leave project and social links in Excalidraw Help.
export function BoardMenu() {
  const Item = MainMenu.DefaultItems;
  return (
    <MainMenu>
      <Item.LoadScene />
      <Item.SaveToActiveFile />
      <Item.Export />
      <Item.SaveAsImage />
      <Item.SearchMenu />
      <Item.Help />
      <Item.ClearCanvas />
      <MainMenu.Separator />
      <Item.ChangeCanvasBackground />
    </MainMenu>
  );
}

// Upstream exposes no props for these controls and supplies a close button
// only for fullscreen dialogs. Keep the integration local to the live editor.
export function EditorControls({ api }: { api: ExcalidrawImperativeAPI }) {
  useEffect(() => {
    const editor = document.querySelector("#editor");
    if (!editor) return;
    function label(selector: string, name: string) {
      const button = editor?.querySelector(selector);
      if (button && !button.hasAttribute("aria-label")) button.setAttribute("aria-label", name);
    }
    let previous: Pick<ReturnType<typeof api.getAppState>, "openDialog" | "openSidebar" | "openMenu"> | undefined;
    let frame = 0;
    function refresh() {
      const state = api.getAppState();
      const { openDialog, openSidebar, openMenu } = state;
      if (previous && previous.openDialog === openDialog && previous.openSidebar === openSidebar &&
          previous.openMenu === openMenu) return;
      previous = { openDialog, openSidebar, openMenu };
      cancelAnimationFrame(frame);
      label(".main-menu-trigger", "Canvas menu");
      if (openSidebar) {
        // Upstream excludes the inner icon from outside clicks. VoiceOver can
        // press the wrapper itself, closing and immediately reopening Library.
        editor?.querySelector(".sidebar-trigger__label-element")?.setAttribute("data-prevent-outside-click", "");
        label('.sidebar-tab-trigger[aria-controls$="-search"]', "Search");
        label('.sidebar-tab-trigger[aria-controls$="-library"]', "Library");
        label(".library-menu-dropdown-container button[aria-haspopup=menu]", "Library actions");
      }
      if (openDialog?.name !== "help") return;
      frame = requestAnimationFrame(addClose);
    }
    function addClose() {
      const dialog = document.querySelector(".HelpDialog");
      const title = dialog?.querySelector(".Dialog__title");
      if (!title || !dialog || dialog.querySelector(".Dialog__close")) return;
      dialog.setAttribute("aria-labelledby", title.id);
      const close = document.createElement("button");
      close.type = "button";
      close.className = "Dialog__close";
      close.textContent = "Close";
      close.onclick = () => api.updateScene({ appState: { openDialog: null }, captureUpdate: "NEVER" });
      title.append(close);
      // Upstream schedules autofocus on the second link after mounting.
      setTimeout(() => {
        if (close.isConnected && dialog.contains(document.activeElement)) close.focus();
      }, 0);
    }
    refresh();
    const off = api.onChange(refresh);
    return () => { off(); cancelAnimationFrame(frame); };
  }, [api]);
  return null;
}
