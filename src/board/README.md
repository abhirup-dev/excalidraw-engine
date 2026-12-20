# Board commands and rendering

The engine stores boards in SQLite. `src/board` provides shorthand editing, layout, Mermaid blocks, screenshots and rendering. The sidecar owns the [V2 API](../../docs/HTTP-v2.md). Open a board at `/b/<id>`, edit it through `board`, and use `/v2` for live sessions. See [architecture](../../docs/ARCHITECTURE.md) for deployment boundaries and [AGENTS.md](../../AGENTS.md) for engineering policy.

## Origin

Trimmed from [mcp-excalidraw-server](https://github.com/yctimlin/mcp_excalidraw) 2.1.2 by yctimlin, MIT
(see `LICENSE`).

| Here                                              | From upstream                                                                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ts`                                        | `server.ts` element routes and helpers (validation, arrow binding, rerouting, text sync, snapshots), ported to a class without globals                                                                     |
| `domain.ts`                                       | the block edit, screenshot and snapshot listing behind those routes, shared with the v2 agent API (`src/sidecar/agent-api.ts`)                                                                          |
| `cli.ts`, `client.ts`, `prepare.ts`, `arrange.ts` | `cli/*`, `core/canvas-client.ts`, `core/normalize.ts`, `core/describe.ts`, `core/geometry.ts`                                                                                                              |
| `upstream/`                                       | verbatim `dist/` build output: the headless renderer (`core/render/**`), `core/expand-elements.js`, the bundled Excalidraw SDK (`render/excalidraw-node.mjs`); `types.js` trimmed to `normalizeFontFamily` |
| `assets/fonts/`                                   | the bundled TTFs and their licences                                                                                                                                                                        |

`upstream/` is third-party build output: biome skips it, knip ignores its unused exports. To update, copy
the same files from a newer package's `dist/`.
