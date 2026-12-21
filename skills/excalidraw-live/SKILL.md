---
name: excalidraw-live
description: Use for Excalidraw, Agent Boards, collaborative drawing, screenshot annotations, editable Mermaid diagrams and chart reviews. Draw, edit, comment and export with the installed board CLI.
---

# Work on a live board

Use the installed `board` CLI for every diagram change, even with a viewer open. On this Mac it lives at `~/.local/bin/board`. The engine runs independently of the browser and Agent Boards app. Skip MCP, npx canvas servers and per-client CLIs. If the local engine is unavailable, run `board doctor` and report the failing check. Never start a second server or silently switch hosts.

Start with `board`. It reports the engine address and lists active boards without creating anything. Use `board --help` to discover commands and `board update --help` for scoped examples. Output defaults to compact TOON. Add `--json` for a pipeline. Diagnostics go to stderr. A structured error on stdout gives a recovery command. Exit 2 means fix the invocation and exit 1 means a runtime failure.

Choose the intended engine and board explicitly. The default target is the local engine. Use `--target http://host:3077` or BOARD_URL for a remote one. Use `--board NAME` or BOARD for the ID. For a shared link use the full URL as `--target` and omit conflicting board overrides. Confirm the ID before editing existing work. Host and ID stay the same whether there are zero viewers or several.

For a new task, choose a unique ID, set BOARD in the shell and run `board create --board "$BOARD"` once. An unknown ID does not open a new board. For an existing task, start at `board describe`. Use `board status --board "$BOARD"` for the current revision and connected viewers. The web address from `board link` opens the same board. Use the engine's plain tailnet origin for a link another device can open. Anyone with network access can edit. There are no tokens, grants or expiry times.

## Edit and verify

1. Read `board describe` first. The compact graph shows the epoch, revision, IDs, bindings and unresolved comments. Use `board get ID --full` for one element’s full label and geometry. Keep the same scope on both reads, for example `board describe --target http://host:3077 --board design` followed by `board get api --full --target http://host:3077 --board design`. Use `board describe --full` for the whole graph or `board describe --json` for a program that needs every field. Choose stable new IDs.
2. Use the epoch from describe in place of E. Preview against that epoch and revision. For example, on an empty board run `board add '{"id":"api","type":"rectangle","x":40,"y":60,"width":180,"height":80,"label":{"text":"API"}}' --if-epoch E --if-rev 0 --dry-run`. Inspect the derived label and overlap warnings. Dry runs leave the revision unchanged.
3. Repeat without `--dry-run` to commit. For retries, specify the same unique `--tx-id` for the same edit. Record the returned revision. Use incremental commands such as `board update api '{"x":240}' --if-epoch E --if-rev 1`. Substitute the latest revision in every example. JSON can also come from a file or stdin with `-`.
4. On a stale revision, read `board changes --epoch E --since 1` and `board describe`. Preserve edits by others, recalculate the patch and preview at the new revision. Use `board wait --epoch E --since 2 --timeout 30000` for further edits or comments. Timeout is in milliseconds. If the epoch changed or history expired, read a fresh export.
5. Inspect `board capture --out review.png` (or `--out review.svg`) for clipping and overlap. It renders headlessly with no connected viewer. Correct issues and check again. Use `board camera '{"action":"fit"}'` only when a viewer is connected. Report unsynced changes explicitly.

## Open and share

When showing a board, run [open-board](scripts/open-board) from this skill directory. On the Mac this opens the browser and sends the same HTTP board to a sidebar tab in Agent Boards. Reuse the tab for later edits. Headless edits need no window. Run the launcher on the viewing machine, even when the engine is remote.

- Local example: `./scripts/open-board --target http://127.0.0.1:3077 --board design`
- Remote example: `./scripts/open-board --target http://host:3077/b/design`
- Share with `board link --share --board design` on the host or `board link --target http://host:3077 --board design` for an existing remote engine. Give the user the clickable HTTP link. Loopback addresses work only on the host. For HTTPS links paste the original URL in Mac Home.
- Confirm the board with `board status --board design --json` using the same target. A viewer count alone cannot identify a native tab.

Start a thread with `board comment api "Check the label" --if-epoch E`. For review, run `board comments` and read the selected thread with `board comments --full`. Reply with `board reply THREAD "Done" --if-epoch E` using the thread ID and epoch from that read. For text starting with a dash, use `board reply --if-epoch E -- THREAD "- Done"`. Comments and replies advance the board revision. Refresh with `board status --json` before the next guarded edit. Check the thread before retrying an interrupted reply. The agent name comes from `AGENT_BOARDS_ACTOR`, a detected Codex or Claude session, or `board-cli`. Use `board wait --epoch E --since 2` with the latest revision to follow further comments and edits.

For a bound arrow, use `board add '{"id":"flow","type":"arrow","x":0,"y":0,"start":{"id":"api"},"end":{"id":"db"}}' --dry-run` with two existing shape IDs. Check startBinding and endBinding in the preview before committing.

Save a checkpoint with `board snapshot before` ahead of large changes. Restore with `board restore before --if-epoch E --if-rev 9`. Only clear, replace, import or restore when requested. Avoid overriding revision checks. Archive is recoverable with `board unarchive`.

## Formats

Use `board block put flow 'flowchart LR; A-->B'` (or `-` for stdin) for editable Mermaid, including `flowchart`, `sequence`, `state`, `gantt`, `sankey`, `pie`, `xychart`, and `mindmap`. See [structured formats](references/visual-formats-structured.md) for stdin diagram and chart examples. Use `board block list` to discover diagrams and `board block source flow` for their source. Use `board link --share` to obtain the engine’s advertised address. With no engine, use `board mermaid flow.mmd --out flow.excalidraw` and `board render flow.excalidraw --out flow.png`.

## Check the drawing

Run `board capture` after edits. Compare the returned epoch and revision to the edit receipt. Use `--full` for all findings or `--strict` to fail on findings or an empty scope. Inspect the image too. Geometry checks can miss poor contrast, rotated text collisions and visual clutter. Font substitutions appear separately in image warnings.

Use one scope at a time. A region shows neighboring content in canvas coordinates. An ID selection isolates elements and bound labels. Omit the scope for the whole board.

```sh
board capture --ids title,card --out card.png
board capture --group legend --out legend.svg
board capture --frame-id checkout --out checkout.png
board capture --region 100,80,800,600 --out detail.png
```

## Annotate screenshots

Choose the board first, for example `export BOARD=review`. Preserve the screenshot aspect ratio. Scale screenshot pixel coordinates by displayed width divided by original width. Overlay positions are relative to the image, so omit the image origin. Preview, then repeat without `--dry-run` using the same epoch and revision.

```bash
board annotate capture.png '{"id":"shot","x":100,"y":80,"width":800,"height":600,"overlays":[{"id":"ring","type":"ellipse","x":25,"y":40,"width":90,"height":50,"strokeColor":"#e03131"}]}' --if-epoch E --if-rev 2 --dry-run
```

Overlays accept the same shorthand as `board add`. Use `"text":"Check this"` on a rectangle or `"label":{"text":"Check this"}`. Bind an arrow with `"startElementId":"note","endElementId":"ring"` or `"start":{"id":"note"},"end":{"id":"ring"}`. Include both target shapes before the arrow in the same array.

Image and overlays commit together. Use `board camera '{"action":"focus","x":100,"y":80,"width":800,"height":600}'` to frame the review for connected viewers. Check a dark crop with `board capture --region 100,80,800,600 --theme dark --scale 2 --out review.png`. Use `board export --json` for a portable scene including image data. When using `board upload` separately, refresh the revision before placing the image.
