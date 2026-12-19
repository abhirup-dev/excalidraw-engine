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

## Phone and tablet links

When the user requests a mobile edit link, use `excalidraw canvas share --board NAME` on the default engine. Verify the gateway is deployed on the tailnet before claiming the link works. Provide the complete URL including its fragment directly to the user. Anyone with the link and network access can edit this board for seven days. Keep it out of logs and public messages. Use `excalidraw canvas share --board NAME --revoke` only when the user requests revocation of all links for that board. Mobile comments are separate from drawing exports and local Mac comments.

## Native diagrams and media

Both viewers use `@abhirup-dev/excalidraw-engine`. Use `excalidraw canvas block put traffic traffic.mmd --board NAME` for **editable** Sankey, Gantt, sequence, state, pie, mindmap and xychart-beta diagrams. Never substitute a screenshot of a diagram. Verify that the exported Sankey uses closed polygon lines, rectangles and text, with no image layer.

For a real raster asset use `excalidraw canvas image photo.png --id photo --size 320,180 --at 100,120 --board NAME`. PNG, JPEG, WebP and GIF bytes travel with the board. An opaque background stays opaque. Use transparent assets for dark mode. Herdr displays a local cached copy and doesn't reproduce image cropping or rotation.

For motion, set `"customData":{"flow":true}` on an arrow or line, preserving existing custom fields. This draws a moving dot along its points in both live viewers. Set it to false to stop. Static exports don't play motion. Avoid unsupported embeds on live boards.

## Guide the camera

Use `excalidraw canvas describe --board NAME` to get element IDs. On a connected board use `excalidraw canvas camera focus ID1 ID2 --board NAME --duration 550 --padding 96`. Other shots are `camera fit`, `camera pan 100 -50` (center moves right and up in board units), `camera zoom 1.5` (150%), and `camera center 300 200 --zoom 2`. Add `--viewer mac` or `--viewer herdr` to limit a shot. Default is all connected viewers. Use `--duration 0` for an instant cut. A shot supersedes the previous move. It leaves elements, selections, undo history, and exports unchanged. Subscriber count confirms dispatch only. Return to fit after a walkthrough unless asked to stay focused.
