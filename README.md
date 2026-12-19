# excalidraw-engine (Agent Boards)

See the [HTTP v2 guide](docs/HTTP-v2.md) for request examples, retry rules and public package imports.

Agents use the `board` CLI and people use the web viewer to edit the same Excalidraw board.
Select the engine with `--target http://host:3077` or BOARD_URL and the board with `--board ID` or BOARD.
The engine works headlessly. Run `board` for a read-only list, `board --help` for commands and
`board add --help` for examples. Output defaults to TOON. Use `--json` for scripts and
`board describe --full` for details. Existing `excalidraw canvas` scripts remain supported.

Status: working prototype, being stabilized. The plan is in [docs/PLATFORM-PROPOSAL.md](docs/PLATFORM-PROPOSAL.md);
work is tracked in Beads (`bd ready`, prefix `eng`). To get the issue database on a new machine run
`scripts/beads-setup.sh`; see [docs/BEADS.md](docs/BEADS.md) for multi-machine setup and sync.

## Layout

How the pieces fit, with the v1 and v2 data flow: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Path | What |
|---|---|
| `src/protocol` | Shared types and checks: canonical elements, ops, Mermaid blocks, v2 messages ([PROTOCOL-v2.md](docs/PROTOCOL-v2.md)) |
| `src/core` | The canonical store (SQLite), transactions, field merge, blobs, ingest, export; imports nothing from board, sidecar or HTTP code |
| `src/legacy`, `src/legacy-import.ts` | v1 board files to canonical elements, and `excalidraw import` ([IMPORT.md](docs/IMPORT.md)) |
| `src/board`, `src/canvas` | The v1 board model: element rules, shorthand expansion, layout, Mermaid blocks, headless renderer |
| `src/sidecar` | The engine: REST, v1 and v2 WebSockets and the web viewer on 127.0.0.1 and the Tailscale IP (`:3077`), board queues, lock |
| `src/backup.ts` | `excalidraw backup` / `restore` |
| `src/log` | Shared logger |
| `src/excalidrawz` | Sync script bundled into the ExcalidrawZ Mac app (board sync, camera and flow helpers) |
| `src/daemon` | systemd/launchd units and `excalidraw doctor` |
| `src/config.ts` | Config file + env (see Configuration) |
| `client/` | v2 reference client (`Session`, `Outbox`, `ExcalidrawBinding`) and the older browser sync client and comments |
| `cli/board.ts`, `cli/excalidraw.ts` | Public v2 CLI and compatibility commands including board commands, `daemon`, `doctor`, `link`, `backup`, `restore`, `import` |
| `skills/excalidraw-live` | Agent skill documenting the CLI |
| `mobile/` | Web viewer (served by the engine at `/b/<board>`) and the Android (Capacitor) shell |
| `experiments/` | Archived prototypes, excluded from tests |
| `docs/` | Design and plan; [BEADS.md](docs/BEADS.md) for issue tracking across machines |

## Quick start (Linux, verified on omarchy)

Needs git, Bun 1.5.0 (the pinned version is in `.bun-version`; on omarchy it comes from mise), and a Chromium for
the viewer tests (`$CHROMIUM_EXECUTABLE`, else `/usr/bin/chromium` / `google-chrome`, else Playwright's cache).
Tailscale is optional: without it the engine serves only `localhost`.

```sh
git clone https://github.com/abhirup-dev/excalidraw-engine.git && cd excalidraw-engine
git switch abhirup/base-platform      # the integration branch during the base-platform work
bun install                           # also installs mobile/ (postinstall)
bun run check                         # tsc + all tests (the viewer and e2e tests build their own bundle)
(cd mobile && bun run build)          # the web viewer the engine serves at /b/<board>
mkdir -p ~/.local/bin
ln -sfn "$PWD/cli/board.ts" ~/.local/bin/board
ln -sfn "$PWD/cli/excalidraw.ts" ~/.local/bin/excalidraw
excalidraw daemon install             # ~/.config/systemd/user/agent-boards.service, absolute paths
excalidraw daemon start               # systemctl --user enable --now agent-boards
excalidraw doctor                     # service, one engine, versions, port owner
board create --board my-board
excalidraw link my-board              # http://<machine>.<tailnet>.ts.net:3077/b/my-board
```

Then open `http://<machine>:3077/` in a browser on any tailnet device for the board list. `bun run ci` runs what CI
runs (frozen install, biome lint, check).

Tests are hermetic: `test/preload.ts` points config, state, store, links DB, logs and `listen` at a temp root before
any test runs, and a test that starts an engine process uses `spawnEngine` from `test/support/engine-process.ts`
(its own root, loopback only, port 0 with the bound port read back, a stub `hc`). `test/hermetic.test.ts` fails if a
test spawns an engine another way.

For a throwaway engine (tests, experiments) run it in the foreground on another port and state dir; it never
touches the service's state:

```sh
root=$(mktemp -d)
AGENT_BOARDS_PORT=4077 AGENT_BOARDS_LISTEN=127.0.0.1 AGENT_BOARDS_CONFIG="$root/config.toml" AGENT_BOARDS_STATE_DIR="$root/state" AGENT_BOARDS_STORE_DIR="$root/store" AGENT_BOARDS_LINKS_DB="$root/links.sqlite" excalidraw daemon run
```

One engine runs per store directory: a second start exits with code 3 and names the running pid and version; a lock
left by a dead engine is taken over.

## macOS (untested in the base-platform run)

The same steps apply; `daemon install` writes a launchd agent (`~/Library/LaunchAgents/dev.abhirup.agent-boards.plist`)
instead of a systemd unit and `daemon start` bootstraps it. The plist is unit-tested only; nothing was run on a Mac
in this phase. `canvas open` opens the Agent Boards Mac app there and the browser elsewhere.

## Running the engine

```sh
excalidraw daemon status     # also: stop, restart; logs: journalctl --user -u agent-boards
excalidraw doctor            # exit 1 if the service, process count, versions or port owner are wrong
```

The unit runs the Bun that ran `install` (absolute path) on this checkout, with `Restart=on-failure`; after a kill
it is back within about 2 s. Re-run `daemon install` after moving the checkout or changing Bun, and
`daemon restart` after pulling new engine code (`doctor` flags a version mismatch). The v2 CLI contacts the selected engine directly. Legacy canvas commands may request service startup.

Agent smoke test:

```sh
export BOARD=smoke
board create
board add '{"id":"hello","type":"rectangle","x":0,"y":0,"width":240,"height":100,"label":{"text":"hi"}}'
board describe
board screenshot --out /tmp/smoke.png
excalidraw link smoke
```

## Opening boards (plain Tailscale addresses)

The engine serves the web viewer itself. Links are stateless: no tokens, no `tailscale serve`, the tailnet is the
access control. It binds 127.0.0.1 and the machine's Tailscale IPv4 (never `0.0.0.0`), plain HTTP.

| Open | URL |
|---|---|
| Board list (browser) | `http://<machine>:3077/` e.g. `http://omarchy:3077/` or `http://omarchy.tail5d69e.ts.net:3077/` |
| One board, live | `http://<machine>:3077/b/<board>` |
| On the same machine | `http://localhost:3077/b/<board>` |

`excalidraw link <board>` prints the address for other machines. Browsers (`Accept: text/html`) get the viewer at
`/b/<board>`; API clients keep the REST routes under `/b/<board>/...`. REST writes answer after they are committed to the
store (an error means nothing was committed); they are recorded as client `X-Client-Id` (default `rest`, the CLI
sends `cli`) with an agent actor named by `X-Actor-Name`. The viewer bundle must be built
(`cd mobile && bun run build`) in the checkout the service runs.

## Backup and restore

```sh
excalidraw backup ~/agent-boards-$(date +%F).tar.gz   # store (boards.db + image blobs), legacy board files, comments; engine may run
excalidraw daemon stop && excalidraw restore FILE && excalidraw daemon start   # old state kept as *.pre-restore-*
bun scripts/verify-restore.ts <state-dir> <work-dir> .  # restore a copied state dir into a temp dir and compare
```

A restored store starts a new history on every board: a new epoch and no remembered transactions, so connected
clients resync from a full snapshot and their outboxes recover as after any epoch change. Restoring an old backup
that has no store over an existing store moves that store aside as well and imports the restored board files into a
new one.

## Importing v1 boards into the store

```sh
excalidraw import --from ~/.local/state/herdr-draw/boards [--board B] [--replace] [--dry-run] [--store DIR] [--json]
```

Converts the v1 `.excalidraw` board files (shorthand, blocks, snapshots, inline images) into `<store_dir>/boards.db`
and compares live counts, IDs, types and geometry. It also checks canonical fields and image references in live elements and snapshots. The source folder is only read, `links.sqlite` is not imported, and re-runs
skip boards already imported. Usage, verification, rollback and the Mac-snapshot proof: [docs/IMPORT.md](docs/IMPORT.md).

## Exporting a board from the store

```sh
excalidraw export <board> board.excalidraw   # or with no file: the scene on stdout
```

Opens `<store_dir>/boards.db` read-only (and images from `<store_dir>/blobs/`) and writes a standard `.excalidraw` file
(`type: "excalidraw"`, `version: 2`): live elements in layer order, images in top-level `files`, Mermaid blocks under
`herdrDraw.blocks`. The file is written atomically (temp file, fsync, rename; mode 0600). Exits 1 when the board is
not in the store. It never migrates the store: one at a different schema from this CLI's is refused unchanged (only
the engine upgrades the store, on start). `excalidraw --board B export [--out F]` still exports the running engine's
copy of the board.

## Configuration

Engine settings use the `AGENT_BOARDS_` prefix. The new names take precedence over compatibility aliases. `AGENT_BOARDS_PORT`, `AGENT_BOARDS_BOARDS_DIR`, `AGENT_BOARDS_LOGS_DIR`, `AGENT_BOARDS_ALLOWED_ORIGINS` and `AGENT_BOARDS_DEBUG` also accept `CANVAS_SIDECAR_PORT`, `HERDR_DRAW_BOARDS`, `HERDR_DRAW_LOGS`, `HERDR_DRAW_ALLOWED_ORIGINS` and `HERDR_DRAW_DEBUG`, respectively. Restart the daemon after changing configuration. For the CLI, use BOARD and BOARD_URL or explicit `--board` and `--target`.

`~/.config/agent-boards/config.toml` (or `$AGENT_BOARDS_CONFIG`), every key optional. Environment beats the file,
the file beats the default. Unknown keys and binding all interfaces (`0.0.0.0`, `::`) are rejected.

| Key | Env | Default |
|---|---|---|
| `port` | `AGENT_BOARDS_PORT` | `3077` |
| `listen` (list) | `AGENT_BOARDS_LISTEN` (comma list) | `["127.0.0.1", "tailscale"]` (`tailscale` = this machine's Tailscale IPv4, re-checked every 30 s off the event loop; the Tailscale IPv6 is never bound; why there is no tailnet listener, e.g. tailscale not installed, is logged once) |
| `state_dir` | `AGENT_BOARDS_STATE_DIR` | `$XDG_STATE_HOME/herdr-draw` (`~/.local/state/herdr-draw`) |
| `boards_dir` | `AGENT_BOARDS_BOARDS_DIR` | `<state_dir>/boards` (v1 board files: read for boards not yet in the store, never written) |
| `logs_dir` | `AGENT_BOARDS_LOGS_DIR` | `<state_dir>/logs` |
| `public_origin` | `AGENT_BOARDS_PUBLIC_ORIGIN` | none (`excalidraw link` then uses the MagicDNS name) |
| `store_dir` | `AGENT_BOARDS_STORE_DIR` | `$XDG_STATE_HOME/agent-boards` (the SQLite store `boards.db` and `blobs/`; the single-instance lock `.engine.lock`, which import, restore and doctor also read) |
| `export_dir` | `AGENT_BOARDS_EXPORT_DIR` | none (mirror off). When set, the store-backed engine also writes each board one way to `<export_dir>/<board>.excalidraw` about a second after a commit (atomic writes). The folder is never read back. |
| `tx_retention_days` | `AGENT_BOARDS_TX_RETENTION_DAYS` | `7` (how long resent v2 transactions are recognised; the engine's hourly GC trims older tx rows and tombstones past each board's horizon) |
| `viewer_dir` | `AGENT_BOARDS_VIEWER_DIR` | `<repo>/mobile/dist` |

Boards persist in the store, `<store_dir>/boards.db` (elements, blocks, snapshots, revisions) with images in
`<store_dir>/blobs/`. The engine never writes `<boards_dir>`: a board the store does not have yet is read from
`<boards_dir>/<board>.excalidraw` on first use and committed to the store by its first derivation (or move them all
at once with `excalidraw import`, below). Set `export_dir` for readable `.excalidraw` copies. The engine reads legacy reviews from the old mobile database on first board load. New comments live in the board store.

## Browser smoke

`test/e2e/smoke.ts` drives the web viewer in headless system Chromium (`playwright-core`, no browser download) and
exits non-zero on any failure. It opens the viewer, checks the canvas holds every board element, pushes an element
over REST and waits for it live, drags it with the mouse and checks the server and a second tab see it, deletes it
again, and writes `artifacts/smoke/viewer.png` plus `console-errors.txt` (git-ignored). About 6 s.

```sh
bun run e2e:smoke                       # self-contained: own engine (free port, temp state), fixture board
bun run e2e:smoke -- --restart          # also stop and restart the engine; the page must reconnect, board intact
bun run e2e:smoke -- --strict           # fail on any console error or failed request (also STRICT=1)
bun run e2e:smoke -- --url '<viewer link>' --rest http://127.0.0.1:3077/b/<board> [--restart-cmd '<shell>']
```

The default mode never touches `:3077` or `~/.local/state`: it seeds `test/fixtures/base.excalidraw` and builds the
viewer into a temp dir (`--dist <dir>` reuses a build). With `--url` the REST base defaults to the URL itself when
it is a board URL (`http://<host>:<port>/b/<board>`); `--restart` there needs `--restart-cmd`. Other flags:
`--browser <path>` (default from `test/support/chromium.ts`), `--out <dir>`, `--headed`. `bun test` runs it once in
strict restart mode (`test/e2e/smoke.test.ts`).

## Known gaps (tracked)

- Herdr consumes this package as a vendored tarball; the Mac app bundles `client/` at build time. Keep them in
  step until releases are pinned.

## Continuous integration

The active workflows in `.github/workflows/` are `ci.yml` (lint, engine and viewer types, tests), `phase2.yml` (chaos and browser conformance) and `release.yml` (dry runs and tag publication). See [release and rollback](ci/README.md).

Run `bun run test:chaos` for 1,000 seeded two-client scenarios, or `bun run test:chaos 20` for the push CI sample.
Each scenario uses a separate board. One client queues edits offline while the other writes. The test checks both
copies, kills the disposable daemon with SIGKILL every 20 boards and verifies every acknowledged create from a
fresh connection. A final backup and restore exercises epoch recovery. The full CI job runs nightly once this
workflow is on the default branch.
