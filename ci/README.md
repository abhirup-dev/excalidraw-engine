# CI

The GitHub Actions workflow is `.github/workflows/ci.yml` (lint + `bun run check` on every push, weekly clean-clone job).
`bun run ci` runs the same gate locally.

Note: omarchy's `gh` token has no `workflow` scope, so changes to `.github/workflows/` must be pushed from a machine whose token has it (the owner's Mac), or after `gh auth refresh -s workflow` on omarchy.

The sole conformance workflow is `.github/workflows/phase2.yml`. Its browser job runs `bun run test:conformance`. It builds the viewer from the checkout and starts
two separate headless Chromium processes, an isolated daemon with the shared fixture, and both the v2 board CLI and legacy canvas CLI.
Failures include the timed-out step and editor state. Use `CONFORMANCE_HOST` to repeat against a tailnet hostname
on a machine with Tailscale. The chaos job runs 20 scenarios per push and 1,000 nightly.
