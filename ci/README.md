# Local checks and manual workflows

Run focused tests locally while developing. All three GitHub Actions workflows are manual and read-only. Pushes, tags and pull requests trigger no jobs.

- `ci.yml` runs a frozen install, lint and `bun run check` in a clean checkout.
- `phase2.yml` runs browser conformance and 20 chaos scenarios. Use `bun run test:chaos 1000` locally for the longer run.
- `release.yml` checks packaging, install and rollback with a fixed dry-run version. It cannot publish releases.

## Installing an existing release and rolling back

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
