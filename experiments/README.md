# Experiments (archived, not maintained)

Snapshots of throwaway prototypes from the Dec 2026 Agent Boards sprint, kept so the work isn't lost.
They are excluded from `bun test` and `tsc` and may not run as-is: they assumed a T3 scratch folder
with its own `node_modules` and a running sidecar/gateway.

- `t3-embed/`: the T3 inline Excalidraw embed (board.html builder, touch gestures, contents picker,
  adaptive height) and the OSI large-board load test (`live/`, `OSI-network-lab.excalidraw`).
- `architecture-board/`: generator and content for the "Inside Agent Boards" architecture board
  (`board.py`, `part*.json`), plus the audited board export (`actual.excalidraw`).

Built HTML bundles, screenshots, logs and share-link invites were deliberately left out.
