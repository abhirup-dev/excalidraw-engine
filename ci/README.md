# CI

The GitHub Actions workflow is `.github/workflows/ci.yml` (lint + `bun run check` on every push, weekly clean-clone job).
`bun run ci` runs the same gate locally.

Note: omarchy's `gh` token has no `workflow` scope, so changes to `.github/workflows/` must be pushed from a machine whose token has it (the owner's Mac), or after `gh auth refresh -s workflow` on omarchy.

The sole conformance workflow is `.github/workflows/phase2.yml`. Its browser job runs `bun run test:conformance`. It builds the viewer from the checkout and starts
two separate headless Chromium processes, an isolated daemon with the shared fixture, and both the v2 board CLI and legacy canvas CLI.
Failures include the timed-out step and editor state. Use `CONFORMANCE_HOST` to repeat against a tailnet hostname
on a machine with Tailscale. The chaos job runs 20 scenarios per push and 1,000 nightly.

## Release and rollback

The release workflow packages a pinned Bun engine and built web viewer. Changes to the workflow or release scripts on the integration branch exercise the dry-run tag without publishing. Only a pushed version tag such as `v1.2.3` publishes a GitHub Release. Manual runs also skip publication.

Download the matching archive, SHA256SUMS and installer from the private release into the same directory. Verify the checksums with `shasum -a 256 -c SHA256SUMS`. With the pinned Bun on PATH, run `bash install-release.sh install v1.2.3`. The installer stages dependencies in a separate directory, switches the current symlink atomically and restarts the service. The CLI is under `~/.local/share/agent-boards/current/cli/board.ts`.

To switch back to an installed build, run `bash install-release.sh rollback v1.2.2` with the desired previous tag and its pinned Bun. This changes executables only. Back up the database before upgrading across schema changes. Test locally with `scripts/release.sh v0.0.0-dry-run /tmp/board-dist` followed by `scripts/release-smoke.sh v0.0.0-dry-run /tmp/board-dist`.

The installer checks the selected build against the configured database and
boots it with isolated loopback state before switching. Rollback never
downgrades a database. If an older build refuses the schema, keep the newer
engine serving writes and deploy a compatible fix. To recover a pre-upgrade
backup, stop writes, back up the current store, restore the older backup to
a separate state directory with its matching engine, and reconcile later
edits before cutover. Never overwrite the newer store to force a downgrade.

The supervised installer requires a target with verified service activation.
It enables the Linux user service or bootstraps the macOS agent and checks
the version and git revision returned by the configured loopback health
endpoint. A failed check is an installation error. Inspect service logs and
the database schema before attempting rollback.
