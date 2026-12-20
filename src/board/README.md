# src/board: the herdr-draw board

A board is one agent's Excalidraw scene. The sidecar (`src/sidecar`) owns every board on the machine, in
memory, in one process: agents draw through each board's REST API, the canvas mod subscribes to one board
over the sidecar's WebSocket.

```
http://127.0.0.1:$CANVAS_SIDECAR_PORT/b/<board>/api/...   board REST (the excalidraw skill's API)
http://127.0.0.1:$CANVAS_SIDECAR_PORT/b/<board>/health    upstream-compatible health
http://127.0.0.1:$CANVAS_SIDECAR_PORT/health, /boards     sidecar identity ("herdr-draw-sidecar") and board list
ws://127.0.0.1:$CANVAS_SIDECAR_PORT/                      mod protocol (src/canvas/protocol.ts)
```

`<board>` is the agent's local terminal address (`t72`), `default` without one.

## Saved boards

The sidecar saves local boards in `$HERDR_DRAW_BOARDS` or
`${XDG_STATE_HOME:-~/.local/state}/herdr-draw/boards`. It lists saved boards at `/boards`
and opens them on the first REST request or WebSocket subscription. Pending saves are
flushed on normal shutdown. If an existing file cannot be read, the sidecar reports
the problem and leaves it in place. Undo and redo history lasts for the current process.

## Sidecar access

Requests must target `127.0.0.1`, `localhost`, or `[::1]` in the `Host` header, with the sidecar's port.
WebSocket upgrades and REST writes accept native clients that omit `Origin` and browser origins using
HTTP or HTTPS on `127.0.0.1` or `localhost`, on any port. To trust additional browser origins, set
`HERDR_DRAW_ALLOWED_ORIGINS` on the sidecar process to a comma-separated list of exact origins, for example
`https://draw.example.com,https://viewer.example.com:8443`. REST writes with a body require
`Content-Type: application/json`. Browser REST access across origins still requires a same-origin proxy.

## Origin

Trimmed from [mcp-excalidraw-server](https://github.com/yctimlin/mcp_excalidraw) 2.1.2 by yctimlin, MIT
(see `LICENSE`).

| Here                                              | From upstream                                                                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ts`                                        | `server.ts` element routes and helpers (validation, arrow binding, rerouting, text sync, snapshots), ported to a class without globals                                                                     |
| `http.ts`                                         | `server.ts` routes on `Bun.serve`'s Request/Response, same paths, answers and status codes                                                                                                                 |
| `domain.ts`                                       | the block edit, screenshot and snapshot listing behind those routes, shared with the v2 agent API (`src/sidecar/agent-api.ts`)                                                                          |
| `cli.ts`, `client.ts`, `prepare.ts`, `arrange.ts` | `cli/*`, `core/canvas-client.ts`, `core/normalize.ts`, `core/describe.ts`, `core/geometry.ts`                                                                                                              |
| `upstream/`                                       | verbatim `dist/` build output: the headless renderer (`core/render/**`), `core/expand-elements.js`, the bundled Excalidraw SDK (`render/excalidraw-node.mjs`); `types.js` trimmed to `normalizeFontFamily` |
| `assets/fonts/`                                   | the bundled TTFs and their licences                                                                                                                                                                        |

`upstream/` is third-party build output: biome skips it, knip ignores its unused exports. To update, copy
the same files from a newer package's `dist/`.

## Cut

The MCP server and its dependencies, the browser web app (React, Vite build), express/cors/ws/winston/dotenv/zod,
browser sync, the tab-only endpoints (viewport, tab export, from-mermaid and the mermaid packages), image files,
the Obsidian export/import, `share`, `render`, `mermaid` and `install-skill`, auto-start/pidfiles. `screenshot
--renderer browser` is refused (boards render headless). `stop` is a no-op: the sidecar is shared.
