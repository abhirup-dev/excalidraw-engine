# CI

The GitHub Actions workflow is `.github/workflows/ci.yml` (lint + `bun run check` on every push, weekly clean-clone job).
`bun run ci` runs the same gate locally.

Note: omarchy's `gh` token has no `workflow` scope, so changes to `.github/workflows/` must be pushed from a machine whose token has it (the owner's Mac), or after `gh auth refresh -s workflow` on omarchy.
