# Autonomous run log (omarchy)

One entry per closed phase gate and whenever the run stops. Newest last. See `docs/AUTONOMOUS-RUN.md`.

## 2026-12-19 — Phase 0 gate (eng-2xt.1.16) passed

Base: `abhirup/base-platform` at 8beb7da.

Closed: eng-2xt.1.2 (Linux bring-up), 1.3 (CI, workflow staged), 1.4 (version stamp), 1.5 (lock + `daemon run`),
1.6 (systemd service; old unsupervised sidecar pid 5442 replaced), 1.7 (config file), 1.8 (backup/restore),
1.9 (`doctor`), 1.10 (shared fixture board), 1.11 (fresh-clone tests), 1.12 (README), 1.13 (Beads docs),
1.14 (plain-Tailscale addresses), 1.15 (browser smoke harness).

Evidence:
- Fresh HTTPS clone: `bun install && bun run check` 196 pass 0 fail; README steps verified verbatim.
- `excalidraw doctor`: service active+enabled, one engine, versions match (8beb7da), port 3077 owned by the engine.
  kill -9 of the engine: back in 1.5 s under systemd.
- `/health` and `excalidraw canvas status` report version 0.2.0-dev, git sha, startedAt.
- Mac snapshot (copy): backup → restore into a fresh state dir → 27/27 boards open with the source element counts;
  links.sqlite (comments) restored; scripts/verify-restore.ts.
- `http://omarchy:3077/` lists boards; browser smoke `--strict` passes against `http://100.66.99.67:3077/b/fixture-base`,
  `http://omarchy.tail5d69e.ts.net:3077/b/fixture-base` and `http://omarchy:3077/b/fixture-base` (0 console errors).

Decisions taken on defaults (needs-owner):
- eng-2xt.19.15: GitHub refuses `.github/workflows/` pushes (gh token has no `workflow` scope). The workflow is at
  `ci/github-actions.yml`; `bun run ci` is the CI gate until the owner runs `gh auth refresh -s workflow` and moves it.

Open blockers: none.
