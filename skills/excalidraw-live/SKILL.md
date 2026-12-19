---
name: excalidraw-live
description: Build and revise live Excalidraw diagrams with the public board CLI, with or without a web viewer. Use for agent boards, shared diagrams, editable Mermaid blocks and live feedback.
---

# Work on a live board

Start with `board`. It reports the engine address and lists active boards without creating anything. Use `board --help` to discover commands and `board update --help` for scoped examples. Output defaults to compact TOON. Add `--json` for a pipeline. Diagnostics go to stderr. A structured error on stdout gives a recovery command. Exit 2 means fix the invocation and exit 1 means a runtime failure.

Choose the intended engine and board explicitly. The default target is the local engine. Use `--target http://host:3077` or BOARD_URL for a remote one. Use `--board NAME` or BOARD for the ID. Legacy EXCALIDRAW_BOARD and the Herdr terminal ID are fallbacks. Confirm the ID before editing existing work. Host and ID stay the same whether there are zero viewers or several.

For a new task, choose a unique ID, set BOARD in the shell and run `board create --board "$BOARD"` once. An unknown ID does not open a new board. For an existing task, start at `board describe`. Use `board status` for the current revision and connected viewers. The web address from `board link` opens the same board. Use the engine's plain tailnet origin for a link another device can open. Anyone with network access can edit. There are no tokens, grants or expiry times.

## Edit and verify

1. Read `board describe` first. The compact graph shows the epoch, revision, IDs, bindings and unresolved comments. Use `board get ID --full` for one element’s full label and geometry. Keep the same scope on both reads, for example `board describe --target http://host:3077 --board design` followed by `board get api --full --target http://host:3077 --board design`. Use `board describe --full` for the whole graph or `board describe --json` for a program that needs every field. Choose stable new IDs.
2. Use the epoch from describe in place of E. Preview against that epoch and revision. For example, on an empty board run `board add '{"id":"api","type":"rectangle","x":40,"y":60,"width":180,"height":80,"label":{"text":"API"}}' --if-epoch E --if-rev 0 --dry-run`. Inspect the derived label and overlap warnings. Dry runs leave the revision unchanged.
3. Repeat without `--dry-run` to commit. For retries, specify the same unique `--tx-id` for the same edit. Record the returned revision. Use incremental commands such as `board update api '{"x":240}' --if-epoch E --if-rev 1`. Substitute the latest revision in every example. JSON can also come from a file or stdin with `-`.
4. On a stale revision, read `board changes --epoch E --since 1` and `board describe`. Preserve edits by others, recalculate the patch and preview at the new revision. Use `board wait --epoch E --since 2 --timeout 30000` for further edits or comments. Timeout is in milliseconds. If the epoch changed or history expired, read a fresh export.
5. Inspect `board screenshot --format png --out review.png` for clipping and overlap. Correct issues and check again. Use `board camera '{"action":"fit"}'` only when a viewer is connected. Report unsynced changes explicitly.

For a bound arrow, use `board add '{"id":"flow","type":"arrow","x":0,"y":0,"start":{"id":"api"},"end":{"id":"db"}}' --dry-run` with two existing shape IDs. Check startBinding and endBinding in the preview before committing.

Save a checkpoint with `board snapshot before` ahead of large changes. Restore with `board restore before --if-epoch E --if-rev 9`. Only clear, replace, import or restore when requested. Avoid overriding revision checks. Archive is recoverable with `board unarchive`.

## Formats and existing scripts

Use `board block put flow 'flowchart LR; A-->B'` for editable Mermaid. See [structured formats](references/visual-formats-structured.md) for diagram examples. Prefer editable elements for diagrams. For a local raster asset on the local engine, the compatibility command `excalidraw canvas image photo.png --id photo --size 320,180 --at 100,120 --board NAME` uploads the file. The v2 image command places an already uploaded fileId.

`board export --json` returns canonical engine state. For a portable drawing, use `excalidraw canvas export --board NAME > drawing.excalidraw` against the local engine. Existing `excalidraw canvas` and `herdr-draw canvas` scripts retain their JSON, stdin, raw export and exit-code conventions, including 3 for an unreachable board where supported. These legacy clients use local port configuration. BOARD_URL only targets the new CLI. See [legacy command syntax](references/canvas.md) when maintaining an existing script.
