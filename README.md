# excalidraw-engine (Agent Boards)

Live Excalidraw boards that agents (through the `excalidraw` CLI) and people (Herdr, the Agent Boards Mac
app, the web viewer, Android) edit together. This repo holds the board engine, the sync sidecar, the agent
CLI, the shared browser client, the share gateway, the mobile shell and the agent skill.

Status: working prototype, being stabilized. The plan is in [docs/PLATFORM-PROPOSAL.md](docs/PLATFORM-PROPOSAL.md);
work is tracked in Beads (`bd ready`, prefix `eng`). To get the issue database on a new machine run
`scripts/beads-setup.sh`; see [docs/BEADS.md](docs/BEADS.md) for multi-machine setup and sync.

## Layout

| Path | What |
|---|---|
| `src/board`, `src/canvas` | Element rules, shorthand expansion, layout, Mermaid blocks, headless renderer |
| `src/sidecar` | Sync server on `127.0.0.1:3077` (REST + WebSocket), board persistence |
| `src/sharing` | Share links and the gateway on `:9443` (sqlite grants), serves `mobile/dist` |
| `client/` | Browser sync client and comments, used by the Mac app and the web viewer |
| `cli/excalidraw.ts` | Agent CLI (`excalidraw canvas ...`) |
| `skills/excalidraw-live` | Agent skill documenting the CLI |
| `mobile/` | Web viewer and Android (Capacitor) shell. WIP, not on the desktop path |
| `experiments/` | Archived prototypes, excluded from tests |
| `docs/` | Design and plan; [BEADS.md](docs/BEADS.md) for issue tracking across machines |

## Set up (Linux or macOS)

Requires Bun 1.4+ (on omarchy it comes from mise) and, for the viewer tests, a Chromium: `$CHROMIUM_EXECUTABLE`,
else `/usr/bin/chromium` / `google-chrome`, else Playwright's cache (`bunx playwright install chromium-headless-shell`).

```sh
bun install                 # also installs mobile/ (postinstall)
bun run check               # tsc + all tests; the viewer test builds its own bundle into a temp dir
bun run ci                  # what CI runs: frozen install, biome lint, check
(cd mobile && bun run build) # only needed to serve the viewer from mobile/dist
ln -sfn "$PWD/cli/excalidraw.ts" ~/.local/bin/excalidraw
```

Run the engine in the foreground (one per state dir: a second start exits with code 3 and names the running pid
and version; a lock left by a dead engine is taken over):

```sh
excalidraw daemon run        # CANVAS_SIDECAR_PORT, HERDR_DRAW_BOARDS pick the port and state dir
```

Supervised (the normal way; the CLI never spawns the engine itself):

```sh
excalidraw daemon install    # writes ~/.config/systemd/user/agent-boards.service (macOS: a launchd agent)
excalidraw daemon start      # systemctl --user enable --now agent-boards
excalidraw daemon status     # also: stop, restart; logs: journalctl --user -u agent-boards
```

`excalidraw doctor` checks the service, that exactly one engine runs, CLI vs engine version, and who owns the
port; it exits 1 if anything fails.

The unit runs the Bun that ran `install` (absolute path) on this checkout, with `Restart=on-failure`. Re-run
`daemon install` after moving the checkout or changing Bun.

Smoke test:

```sh
export EXCALIDRAW_BOARD=smoke
excalidraw canvas start
excalidraw canvas add --one '{"id":"hello","type":"rectangle","x":0,"y":0,"width":240,"height":100,"label":{"text":"hi"}}'
excalidraw canvas screenshot --out /tmp/smoke.png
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
`/b/<board>`; API clients keep the REST routes under `/b/<board>/...`. The viewer bundle must be built
(`cd mobile && bun run build`) in the checkout the service runs.

## Backup and restore

```sh
excalidraw backup ~/agent-boards-$(date +%F).tar.gz   # boards, snapshots, inline images, comments; engine may run
excalidraw daemon stop && excalidraw restore FILE && excalidraw daemon start   # old state kept as *.pre-restore-*
bun scripts/verify-restore.ts <state-dir> <work-dir> .  # restore a copied state dir into a temp dir and compare
```

## Configuration

`~/.config/agent-boards/config.toml` (or `$AGENT_BOARDS_CONFIG`), every key optional. Environment beats the file,
the file beats the default. Unknown keys and binding all interfaces (`0.0.0.0`, `::`) are rejected.

| Key | Env | Default |
|---|---|---|
| `port` | `CANVAS_SIDECAR_PORT` | `3077` |
| `listen` (list) | `AGENT_BOARDS_LISTEN` (comma list) | `["127.0.0.1", "tailscale"]` (`tailscale` = this machine's Tailscale IPv4, re-checked every 30 s) |
| `state_dir` | `AGENT_BOARDS_STATE_DIR` | `$XDG_STATE_HOME/herdr-draw` (`~/.local/state/herdr-draw`) |
| `boards_dir` | `HERDR_DRAW_BOARDS` | `<state_dir>/boards` |
| `logs_dir` | `HERDR_DRAW_LOGS` | `<state_dir>/logs` |
| `public_origin` | `AGENT_BOARDS_PUBLIC_ORIGIN` | none (`excalidraw link` then uses the MagicDNS name) |
| `viewer_dir` | `AGENT_BOARDS_VIEWER_DIR` | `<repo>/mobile/dist` |
| `gateway_port` (legacy) | `AGENT_BOARDS_GATEWAY_PORT` | `9443` |
| `gateway_origin` (legacy) | `AGENT_BOARDS_ORIGIN` | the old Mac tailnet origin |

Boards are saved as `<boards_dir>/*.excalidraw`; legacy share links live in
`~/.local/state/agent-boards-mobile/links.sqlite`.

## Browser smoke

`test/e2e/smoke.ts` drives the web viewer in headless system Chromium (`playwright-core`, no browser download) and
exits non-zero on any failure. It opens the viewer, checks the canvas holds every board element, pushes an element
over REST and waits for it live, drags it with the mouse and checks the server and a second tab see it, deletes it
again, and writes `artifacts/smoke/viewer.png` plus `console-errors.txt` (git-ignored). About 6 s.

```sh
bun run e2e:smoke                       # self-contained: own engine (free port, temp state) + gateway, fixture board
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

- `canvas open` only knows the macOS app; `canvas share` prints a hard-coded tailnet origin unless
  `AGENT_BOARDS_ORIGIN` is set, and doesn't start the gateway (`bun src/sharing/gateway.ts`).
- Herdr consumes this package as a vendored tarball; the Mac app bundles `client/` at build time.
  Keep them in step until releases are pinned (Phase 0).
