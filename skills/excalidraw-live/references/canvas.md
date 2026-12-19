# Live board commands

Set EXCALIDRAW_BOARD for the examples below, or append `--board NAME` to each command. Use `excalidraw canvas open` once.

## Elements

`add` takes a JSON array (a file or stdin), or one element with `add --one '{...}'`. `apply` takes a
patch: `{"create":[...],"update":[{"id":"a","set":{...}}],"delete":["id"]}`.

- Give every element, arrows included, an `id` that says what it is (`api`, `api-db`). `add` refuses
  an id that already exists (exit 2): change it with `update`.
- `"text"` on a shape is its label. `fontSize`, `verticalAlign` (`top`/`middle`/`bottom`) and
  `textAlign` (`left`/`center`/`right`) next to it style the label.
  On an imported scene, update an existing bound label using the text element ID whose `containerId`
  points to that shape or arrow.
- Arrows: for `add`, bind to shapes with `startElementId` / `endElementId`. To change a binding with
  `update` or `apply`, use `"start":{"id":"shape-id"}` or `"end":{"id":"shape-id"}`.
  Set `"elbowed":true` and relative `points` in the same edit for a custom route. The router
  adjusts points at the bindings, so inspect the result. `"text"` on an arrow labels it.
- `fontFamily`: `"excalifont"`, `"helvetica"`, `"cascadia"`, or `"1"`-`"8"`.

```bash
excalidraw canvas add <<'EOF'
[
  {"id": "zone", "type": "rectangle", "x": 0, "y": 0, "width": 320, "height": 380,
   "strokeStyle": "dashed", "text": "Backend", "verticalAlign": "top", "textAlign": "left"},
  {"id": "api", "type": "rectangle", "x": 70, "y": 60, "width": 180, "height": 60, "text": "API",
   "strokeColor": "#1971c2", "backgroundColor": "#a5d8ff", "fillStyle": "solid"},
  {"id": "db", "type": "rectangle", "x": 70, "y": 260, "width": 180, "height": 60, "text": "Postgres"},
  {"id": "api-db", "type": "arrow", "x": 0, "y": 0, "startElementId": "api", "endElementId": "db", "text": "SQL"}
]
EOF
```

## Do and don't

Plan with these limits and the first batch comes back without warnings. (0, 0) is the top left;
x grows right, y grows down.

Do:
- **Size shapes to their labels:** width ≥ characters × 11 + 40 at the default font (20), × 9 at
  16. "Payments gateway API" (20 characters) needs about 240px. Height 60 for one line, 80 for two.
  Changing a box's label grows the box to fit (top-left fixed, never shrinking), except a locked or framed
  box or a label wider than 1600px; those keep their size and the write warns about the overflow.
- **Leave room for arrow labels:** the gap between two shapes ≥ label characters × 13 + 40. "HTTPS 443"
  (9 characters) needs about 160px; an unlabelled arrow needs 40px.
- **Keep the canvas tall:** rows 80-120px apart, at most 3-4 boxes per row, the scene taller than
  it is wide.
- **Draw zones first,** 50px larger than what they hold, with a top-left title (`"verticalAlign": "top",
  "textAlign": "left"`, dashed stroke). A later element is drawn on top, and there's no restack yet.
- **Route around obstacles** with `points` (relative to `x`, `y`) or `"elbowed": true` on bound arrows.

Don't:
- Don't label every arrow: only when the label says something (a protocol, a port, a direction).
- Don't use fonts under 16 (titles 20).
- Don't draw an arrow through an unrelated shape; move the shape or route the arrow.

Colours (`strokeColor`/`backgroundColor`, `"fillStyle": "solid"`): `#1971c2`/`#a5d8ff` blue,
`#2f9e44`/`#b2f2bb` green, `#e03131`/`#ffc9c9` red, `#e8590c`/`#ffd8a8` orange, `#9c36b5`/`#eebefa`
purple, `#0c8599`/`#99e9f2` cyan, `#868e96`/`#e9ecef` gray.

If `add`, `apply` or `update` still returns `warnings` (each names the element and the size it
needs), fix them before you go on.

## Check, then edit

After each batch, run `screenshot`. It prints JSON whose `file` is a PNG: open it and check that all
text shows, nothing overlaps, and no arrow crosses an unrelated shape. Fix what you see, then
screenshot again.

- `describe` lists ids, positions, labels, arrow endpoints (`from a -> b`) and frame names. Find
  elements by id or label, not coordinates. `query --type`/`--bbox`/`--filter k=v` and `get <id>`
  return the JSON.
- `update <id> --set '{...}'` changes one element; bound arrows follow. `delete <id> ...` removes.
  `apply` does many changes at once.
- `arrange align --ids a,b --to left|center|right|top|middle|bottom`,
  `arrange distribute --ids a,b,c --to horizontal|vertical`, `arrange group|duplicate --ids a,b`.
- `snapshot save <name>` before a risky change, `snapshot restore <name>` to go back.
- Files: `export --out diagram.excalidraw`, `import diagram.excalidraw [--replace]`,
  `screenshot --out diagram.png` (or `.svg`).
- `excalidraw canvas help <command>` shows one command's flags.

## Editable Mermaid blocks

Use [structured diagrams and mixed edits](visual-formats-structured.md) for named blocks, guarded
source updates, and switching between generated and native geometry.

For a custom computed diagram, a Bun or TypeScript program can print an element array to
`excalidraw canvas add -`, or print a patch to `excalidraw canvas apply -`. Use stable IDs so follow-up
scripts can target individual elements.

