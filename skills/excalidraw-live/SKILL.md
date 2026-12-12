---
name: excalidraw-live
description: Open and co-edit a live Excalidraw board in Agent Boards, the local macOS ExcalidrawZ fork. Use for live editable diagrams, shared Herdr boards, or when the user asks to draw in ExcalidrawZ.
---

Use the installed `excalidraw` CLI. Choose a short unique board name per task, or reuse the user's named board. Use the same name for every call. If the user wants the Herdr pane's board, use its terminal ID. Never guess which existing board to modify.

1. Check `excalidraw canvas list` and open with `excalidraw canvas open --board architecture`. Substitute the chosen name. Reopening is unnecessary while the document stays visible.
2. Run `excalidraw canvas describe --board architecture` before changes. Refer to stable element IDs. Check `excalidraw canvas status --board architecture` for connected viewers.
3. Read [canvas commands](references/canvas.md) or [editable Mermaid blocks](references/visual-formats-structured.md). For examples without a board flag, set EXCALIDRAW_BOARD to the chosen name in that command's environment.
4. Apply incremental edits. Preserve user edits. Snapshot before large changes. Use explicit import or replace only when requested.
5. Run `excalidraw canvas screenshot --board architecture` and inspect the image. Correct overlap and clipping. Report unresolved offline or sync warnings.

For a file to share, use `excalidraw canvas export --board architecture --out architecture.excalidraw`. Files in the private links directory only open a session. Never edit or distribute those empty launch references.
