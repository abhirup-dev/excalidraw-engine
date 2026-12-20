# Structured diagrams

Put a small Mermaid source into a named block to let the converter place nodes and route internal
arrows. The result is editable on the live canvas. Use one block per independently revised diagram.
Open the [live canvas](canvas.md) once if needed.

## Generate, then revise

```bash
board block put release - <<'EOF'
flowchart TD
  Start --> Review --> Ship
EOF
```

To revise a block, read its source and revision with `GET /v2/boards/<id>/blocks?target=release`. Keep the same block ID. Use the returned epoch and revision for the write. If another edit lands, read again and merge it.

```bash
board block put release 'flowchart TD
  Start --> Review --> Verify --> Ship' --if-epoch E --if-rev 3
```

A sequence is equally small. Insert a message in the source to place it between existing messages.

```bash
board block put trace - <<'EOF'
sequenceDiagram
  Client->>API: Submit
  API-->>Client: Accepted
EOF
```

Chart and flow-mix diagrams use the same stdin form:

```bash
board block put budget - <<'EOF'
pie title Spend
  "Compute" : 60
  "Storage" : 40
EOF

board block put latency - <<'EOF'
xychart-beta
  title "API p95 (ms)"
  x-axis [Mon, Tue, Wed]
  y-axis "ms" 0 --> 100
  bar [42, 68, 55]
EOF

board block put flow-mix - <<'EOF'
sankey-beta
  Traffic,API,60
  Traffic,Cache,40
  API,DB,60
EOF
```

For more syntax, see [flowchart](https://mermaid.js.org/syntax/flowchart.html),
[sequence](https://mermaid.js.org/syntax/sequenceDiagram.html), [Gantt](https://mermaid.js.org/syntax/gantt.html),
[Sankey](https://mermaid.js.org/syntax/sankey.html), [pie](https://mermaid.js.org/syntax/pie.html),
[XY chart](https://mermaid.js.org/syntax/xyCharts.html), and [mindmap](https://mermaid.js.org/syntax/mindmap.html).
Use Gantt `after <task-id>` for dependent dates.
For Sankey, check input totals. Add native value labels if each ribbon needs a number.
Only `flowchart`, `swimlane`, `sequence`, `class`, `state`, `sankey`, and `mindmap` emit stable
`:anchor:` node IDs across regenerations; `pie`, `xychart`, and `gantt` emit ephemeral `:part:` IDs.

## Current offline limits

The public `board` CLI requires a running engine and does not yet expose standalone offline Mermaid
conversion or local `.excalidraw` rendering (unlike `herdr-draw mermaid convert` and `herdr-draw render`).
To render or export via `board`, place the diagram on a board and use `board screenshot --format png|svg --out FILE`
or `board export --json`.
## Choose the edit by what changes

| Request | Approach |
|---|---|
| Change the flow, message order, task dependencies, or quantities | Edit the affected block source with a guarded `put`. |
| Move an entire diagram | POST to `/v2/boards/<id>/block` with a unique transaction ID, target, action `move`, x and y. Move separate annotations or borders alongside it as needed. |
| Bend an arrow, adjust a label visually, or restyle one shape | Use [native element edits](canvas.md#elements) on the current ID. Keep the block attached for occasional touch-ups. |
| Add notes, borders, or links between blocks | Create independent native elements with their own IDs. Bind arrows to node IDs found via `describe`. |

For example, keep a review note independent while its arrow points into the flow. Use the visible
Review shape ID from `describe` and put the note in free space.

```bash
board add - <<'EOF'
[
  {"id":"review-note","type":"rectangle","x":285,"y":244,"width":175,"height":58,"text":"Check timing"},
  {"id":"review-note-link","type":"arrow","x":0,"y":0,"startElementId":"review-note",
   "endElementId":"release:anchor:flowchart:Review"}
]
EOF
```

Before a source change, inspect live labels, styling, and bindings. Save a snapshot when substantial
manual work is at stake. Carry semantic edits into Mermaid and record any visual overrides to keep.
A changed source regenerates the block members. Keep Mermaid node keys stable. Find generated
arrows again by endpoints and label before restoring bends and styles. Independent notes survive.
Native arrows keep bindings to surviving IDs and lose bindings to removed IDs. Check their bends
and rebind replaced endpoints. Screenshot the whole scene to check spacing, labels, and routes.

## Hand off a block to native edits

Save a checkpoint first. POST to `/v2/boards/<id>/block` with a unique transaction ID, target and action `detach`. Inspect the surviving IDs with `board describe` before editing any shapes or bindings. See the [HTTP contract](../../../docs/HTTP-v2.md).
