# Live board commands

Set `BOARD` and `BOARD_URL`, or pass `--board NAME --target http://host:3077`. Use `board describe` to inspect an existing board. Create one explicitly with `board create`.

## Elements

`board add` accepts one JSON element or an array. Pass a file or use `-` for stdin. Use `board update ID JSON` for field edits and `board apply` for canonical transactions.

- Give every element, arrows included, an `id` that says what it is (`api`, `api-db`). `add` refuses
  an id that already exists: change it with `update`.
- `"text"` on a shape is its label. `fontFamily`, `fontSize`, `verticalAlign` (`top`/`middle`/`bottom`) and
  `textAlign` (`left`/`center`/`right`) next to it style the label.
  If `board get ID --json` shows a nested `label`, update its owner with
  `board update ID '{"label":{"fontFamily":3}}'`. Omitted label fields are preserved except for a matching
  stroke color. If the shape and label share a color, changing the shape stroke updates both.
  Set `label.strokeColor` in the same update to keep a specific text color.
  Use `{"label":null}` to remove it. Generated children such as `ID-label` and `ID:label`
  appear in exports only. For a separately addressable imported text element, use its own ID.
- Arrows: for `add`, bind to shapes with `startElementId` / `endElementId`. To change a binding with
  `update`, use `"start":{"id":"shape-id"}` or `"end":{"id":"shape-id"}`.
  Set `"elbowed":true` and relative `points` in the same edit for a custom route. The router
  adjusts points at the bindings, so inspect the result. `"text"` on an arrow labels it.
- `fontFamily`: `"excalifont"`, `"helvetica"`, `"cascadia"`, or `"1"`-`"8"`.

```bash
board add - <<'EOF'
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

Read `board describe` and inspect a specific shape with `board get ID --full`. Supply the observed `--if-epoch` and `--if-rev` on edits. Preview with `--dry-run`, then commit against the same revision. Check `board screenshot --format png --out review.png` (works headlessly with no viewer connected) and resolve warnings. See [structured formats](visual-formats-structured.md) for Mermaid blocks.
