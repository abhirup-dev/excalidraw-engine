# Importing v1 boards into the store

`excalidraw import` is the one-time move from the v1 engine's board files (`<boards_dir>/<id>.excalidraw`) into the
SQLite store (`<store_dir>/boards.db`, images in `<store_dir>/blobs/`). Design: `docs/PLATFORM-PROPOSAL.md`
section 2.4, "Migration from today". Code: `src/legacy/convert.ts` (per board), `src/legacy-import.ts` (the command).

There is one import path. The running engine uses the same per-board import (`importSavedBoard`) when it first opens
a board that only the legacy folder has, then loads that board from the store; the import commits atomically or
not at all, and a failed one is logged and tried again on the next open (writes to the board are refused until
then).

## Usage

```sh
excalidraw import --from ~/.local/state/herdr-draw/boards              # every <id>.excalidraw in the folder
excalidraw import --from DIR --board t131                              # one board
excalidraw import --from DIR --dry-run                                 # convert and verify into a throwaway store
excalidraw import --from DIR --replace                                 # re-import boards already in the store
excalidraw import --from DIR --store /tmp/try-store --json             # another store dir; JSON report
```

What it does per board:

1. Loads the file read-only (`BoardSaver.load`): `herdrDraw.rawElements` (agent shorthand or editor elements, inline
   images), `herdrDraw.blocks` and `herdrDraw.snapshots`, or the `elements` of a plain Excalidraw scene.
2. Runs the raw elements through the live engine's path: Board rules, then ingest with the SDK step. Shorthand
   becomes canonical elements (`label` → a bound `<id>-label` text, `start`/`end` → arrow bindings, `boundElements`
   recomputed, z-order kept).
3. Moves inline images (`customData.agentFile` or the scene's `files`) into content-addressed blobs. No stored
   element keeps `customData.agentFile`. An image whose data the blob store refuses (corrupt, over 16 MiB) is
   imported without its bytes and listed as `dropped`; verification then reports its missing file.
4. Commits the elements and `block.put` ops in transactions of at most 2000 ops (actor `{kind: "import"}`, client
   `import`), and stores each snapshot (converted the same way, its original `createdAt` kept, `rev` = the board's
   revision after the import). All of a board's writes happen in ONE SQLite transaction: a failure leaves nothing.
5. Verifies against a whole-scene SDK conversion of the raw elements (what the v1 viewer showed): the same live
   element count, the same ids and types, and geometry (`x`, `y`, `width`, `height`) within half a unit; every stored element (live and in snapshots) must be canonical with no shorthand and no
   inline image, and every image's file must be in the blob store.

Output: a table (`board raw expected imported blocks snapshots files status`) and a summary. `raw` is the number of
saved raw elements; `expected` and `imported` are live canonical elements (labels count as their own elements, so
they are usually higher than `raw`). Exit status 1 when any board failed to load or import, or did not verify.

Re-runnable: a board that is already in the store with elements (or has nothing to import) is `skipped`; its counts
are still verified. `--replace` tombstones the board's live elements and re-imports it in the same transaction
(snapshots with the same name are overwritten).

Safety:

- The source folder is only read. Nothing is written, renamed or deleted there.
- `links.sqlite` (comments, share links) is not opened or imported; the command prints where it stays.
- The engine and the importer must not write the same store at once. If a live engine holds the target store's
  `<store_dir>/.engine.lock` (or the `--store` directory's), the import refuses; import into another directory with
  `--store`, or stop the engine first (`excalidraw daemon stop`). A lock whose process is gone, or whose pid now
  belongs to a process that started at another time (a reboot reused it), is stale and does not block.

## Rollback

The importer never changes the old boards folder, so rollback is: stop using the store.

```sh
excalidraw daemon stop
mkdir -p ~/agent-boards-rollback && mv ~/.local/state/agent-boards/boards.db* ~/.local/state/agent-boards/blobs ~/agent-boards-rollback/
```

Then run the previous engine version (it reads `<boards_dir>/*.excalidraw` as before) and start it. Since the
store-backed engine (eng-2xt.2.11) never writes `<boards_dir>`, edits made after the move exist only in the store:
before putting the store aside, write them back with `excalidraw export <board> <boards_dir>/<board>.excalidraw`
for each board you want to keep (or keep `export_dir` pointed at a folder and copy from there). Paths above are
the defaults; use your `store_dir` if configured. To import again later, put the store aside the same way (or use
`--replace`) and rerun `excalidraw import --from <boards_dir>`.

## Proof: the Mac snapshot on omarchy (2026-12-19)

The Mac state snapshot (`~/scratch/agent-boards/mac-state-2026-12-19/`) was copied to a temp dir first; the
snapshot itself was only read, and nothing from it is in the repo. Config, state and store were isolated in the
temp dir:

```sh
P=<temp dir>; cp -a ~/scratch/agent-boards/mac-state-2026-12-19/herdr-draw/boards $P/boards
(cd $P/boards && sha256sum * > $P/before.sha256)
E="HOME=$P/home XDG_STATE_HOME=$P/state XDG_CONFIG_HOME=$P/config AGENT_BOARDS_CONFIG=$P/none.toml AGENT_BOARDS_STORE_DIR=$P/store AGENT_BOARDS_LINKS_DB=$P/links.sqlite HERDR_DRAW_BOARDS=$P/state/boards HERDR_DRAW_LOGS=$P/logs"
env $E bun cli/excalidraw.ts import --from $P/boards            # exit 0
env $E bun cli/excalidraw.ts import --from $P/boards --json     # exit 0, all 27 skipped
(cd $P/boards && sha256sum -c --quiet $P/before.sha256)          # copy unchanged
(cd ~/scratch/agent-boards/mac-state-2026-12-19/herdr-draw/boards && sha256sum -c --quiet $P/before.sha256)   # snapshot unchanged
```

Result: 27 boards, 27 imported, 0 failed; every board's imported count equals the expected count. The expected
counts also equal each file's readable `elements` array (what v1 wrote for Excalidraw). Second run: 27 skipped, all
verified. Both hash checks passed. `excalidraw export t131` from the new store wrote 670 elements.

| board | raw | expected | imported | blocks | snapshots |
|---|---:|---:|---:|---:|---:|
| audit-gemini | 0 | 0 | 0 | 0 | 0 |
| default | 0 | 0 | 0 | 0 | 0 |
| gallery-mindmap | 23 | 23 | 23 | 1 | 0 |
| gallery-motion | 7 | 11 | 11 | 0 | 0 |
| gallery-pie | 13 | 13 | 13 | 1 | 0 |
| gallery-recovery | 19 | 34 | 34 | 1 | 0 |
| gallery-release | 38 | 44 | 44 | 1 | 0 |
| gallery-sync | 59 | 94 | 94 | 1 | 0 |
| gallery-traffic | 28 | 28 | 28 | 1 | 0 |
| gallery-xychart | 43 | 43 | 43 | 1 | 0 |
| inside-agent-boards-1213 | 198 | 198 | 198 | 0 | 4 |
| merge-test | 0 | 0 | 0 | 0 | 0 |
| phone-sync | 3 | 6 | 6 | 0 | 0 |
| render-test | 8 | 8 | 8 | 0 | 0 |
| savetest | 2 | 2 | 2 | 0 | 0 |
| skilltest | 0 | 0 | 0 | 0 | 0 |
| t10y | 31 | 31 | 31 | 0 | 0 |
| t11q | 155 | 162 | 162 | 1 | 0 |
| t11r | 88 | 88 | 88 | 0 | 0 |
| t121 | 53 | 67 | 67 | 0 | 0 |
| t122 | 25 | 25 | 25 | 1 | 0 |
| t125 | 104 | 104 | 104 | 0 | 0 |
| t131 | 618 | 670 | 670 | 0 | 0 |
| t77 | 35 | 35 | 35 | 0 | 0 |
| t7k | 41 | 41 | 41 | 0 | 0 |
| t9f | 46 | 46 | 46 | 0 | 0 |
| t9q | 41 | 41 | 41 | 0 | 0 |

The snapshot has no image elements, so its import moved no blobs (images are covered by `test/legacy-import.test.ts`).

## Repair a legacy board

If first open fails, check `excalidraw doctor` or `/health` (`importFailures`) for the board and reason. REST reads still show readable legacy elements. Writes return HTTP 409 and editor subscriptions stay disconnected until repair.

Stop the daemon, run `excalidraw import --repair BOARD --dry-run`, then `excalidraw import --repair BOARD` and restart the daemon. Repair reads the configured boards directory unless you supply `--from DIR`. It refuses to overwrite a stored board. Valid elements commit together. The source file stays untouched. Inspect `<store_dir>/rejected/BOARD.json` for rejected elements, reasons and dropped image data. Ordinary imports also write this report for dropped images. Dry runs leave no report on disk.

For a single portable scene use `board import scene.excalidraw --board NAME --if-epoch E --if-rev REV`.
The CLI accepts top-level blocks or Excalidraw's herdrDraw.blocks and validates
raster attachments before replacing the scene. Use `board export --board NAME --json`
to include the bytes. HTTP clients opt in with `GET /v2/boards/NAME/export?portable=1`.
The default HTTP export carries file metadata only.

Portable import and replace requests accept up to 32 MiB of JSON including
base64 data and metadata. Each raster is limited to 16 MiB before encoding.
A request over the JSON limit returns HTTP 413 (`too_large`) without replacing
the board. Ordinary transaction messages retain the 4 MiB limit.

### Interrupted restore

A restore with a configured store writes `<store_dir>.restore-pending.json`
beside the store before moving state. Startup and maintenance refuse to open
the store while this journal remains. A crash may have happened on either
side of the last recorded rename.

Stop the supervisor and keep the engine stopped. Copy the journal and all
listed paths to a safe location first. To return to the previous state,
work through `moves` in reverse order, including the SQLite sidecars.

- If `saved` exists, move any replacement at `path` aside and rename the
  saved pre-restore original back to `path`.
- If `existed` was false, move any new `path` aside.
- If `existed` was true and `saved` is absent, leave the original in place.
  If both are absent or the original cannot be identified, keep the journal
  and recover a verified backup into separate directories.

Verify the original paths together before moving the journal aside. Then
restart and check `board doctor`. Retry the restore only from a verified archive.
