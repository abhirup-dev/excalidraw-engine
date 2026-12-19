# Shared fixture board

One small board with every feature the platform must keep. Later tests (SQLite store, importer, protocol v2,
conformance suite) load it instead of building their own scenes.

| File | What it is |
| --- | --- |
| `base.ts` | The builder. Ids live in `ids`; `buildScene()` and `buildReview()` return the fixture. Run `bun test/fixtures/base.ts` to rewrite the two files below. |
| `base.excalidraw` | The scene, a plain Excalidraw file (`type: "excalidraw"`, `version: 2`). `BoardSaver.load` reads it as is. |
| `base.review.json` | The comment threads, the JSON `client/annotations` writes and `src/sharing/store.ts` keeps in `reviews.value`. |

Do not edit the JSON files by hand: `test/fixture-board.test.ts` fails when they differ from the builder.

## Where each feature lives

| Feature | Where |
| --- | --- |
| Complete elements | Every entry in `elements` has all fields of the pinned `@excalidraw/element` type, including `version`, `versionNonce`, `seed`, `index`, `isDeleted`, `boundElements`, `created`. Seeds and nonces hash the id; all timestamps are `FIXTURE_TIME`. |
| Text | `text-title` (free text). Bound labels: `box-client-label` (in a rectangle), `arrow-call-label` (on an arrow), and the two Mermaid node labels. |
| Bound arrows | `arrow-call` binds `box-client` → `box-server` (`startBinding`/`endBinding` with `fixedPoint` and `mode`). Both shapes list it in `boundElements`. `flow:part:edge-A-B` does the same inside the Mermaid block. |
| Image | `image-logo` with `fileId: "file-logo-png"`, a 2x2 PNG in top-level `files`. On load it is attached as `customData.agentFile`. |
| Frame | `frame` ("Request flow"). Children with `frameId: "frame"`: the client and server shapes, the arrow, both labels and the image. |
| Layers | `layer-back`, `layer-middle`, `layer-front` overlap, with indices `a8`, `a8V`, `a9`. All indices are distinct and ascend with array order. |
| Mermaid block | `herdrDraw.blocks[0]` (`id: "flow"`, `source`, `x`, `y`, `members`). Members are `flow:anchor:flowchart:A`, `flow:anchor:flowchart:B` and `flow:part:edge-A-B`. Their labels belong to the block through `containerId`. |
| Comment threads | `base.review.json`: an open thread on `arrow-call` + `box-client` with an edited reply that links `box-server`, and a resolved thread on `layer-middle`. `labels` names every referenced id. |

Run `bun run test:conformance` to build the viewer and exercise this fixture in two isolated Chromium profiles
and the real canvas CLI. The runner in `test/e2e/conformance.ts` accepts `CONFORMANCE_HOST` for a tailnet hostname
and always uses a disposable daemon and data directory. It checks drawing order, text, drag geometry, delete and
undo, then disconnects the first drawing socket while the browser and CLI change different fields on one shape.
Both viewers must converge to the expected order and field values, and the server must agree.
