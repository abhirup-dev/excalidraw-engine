# Autonomous base-platform run (omarchy)

Runbook for the agent that builds the Agent Boards base platform on omarchy without the owner. Read it fully before the first claim. The plan is `docs/PLATFORM-PROPOSAL.md` (design) and the Beads issues labelled `auto-run` (work). Where this file and the proposal disagree, this file wins: it carries the owner's later directions.

## Mission

Make the base platform correct and stable, proven through the web viewer. Work Phases 0 to 4 (`stage-b0` … `stage-b4`) in dependency order until every `auto-run` issue is closed or provably blocked.

Owner directions (2026-12-19):
- **Base first, web only.** The web viewer is the only client in this run. Herdr, Android, the Mac app, the T3 embed and the VPS are out of scope; keep their code compiling, add no features to them.
- **Stateless plain-Tailscale links.** `http://<machine>:3077/b/<board>` opens a board; `http://<machine>:3077/` lists boards. Local clients use `http://localhost:3077`. No `tailscale serve`, no tokens, no extra Tailscale config. Plain HTTP until a core feature needs HTTPS (then `tailscale cert`, see eng-2xt.1.14).
- **No auth or security work now.** Owner tokens and roles (B3-01, B3-02) are deferred. The tailnet is the access control.
- **Keep it simple. Don't lose work.** Everything in git, pushed often.

The owner is not available. Never stop to ask. When a choice is needed, take the plan's default or the simplest option that keeps the base correct, record it (see "When stuck"), and continue.

## Machine facts

| Thing | Value |
|---|---|
| Repo | `~/Codes/Personal/excalidraw-engine` (HTTPS remote; `gh` is the git credential helper; no SSH key) |
| Tailscale | IPv4 `100.66.99.67`, MagicDNS `omarchy.tail5d69e.ts.net` (short `omarchy`) |
| Firewall | nftables input policy drop, but `tailscale0` is accepted. Don't change it. |
| Existing `tailscale serve` routes | Belong to other apps. Don't touch. |
| Bun, bd | via mise (`~/.local/share/mise/shims`) |
| Browser | `/usr/bin/chromium` (also `/usr/bin/helium-browser`). No Ardia on Linux. |
| Browser harness | `~/scratch/agent-boards/browser-harness/` (`smoke.ts`, README): Playwright `playwright-core` + system Chromium, headless. Port it into the repo in eng-2xt.1.15. |
| Mac data snapshot | `~/scratch/agent-boards/mac-state-2026-12-19/` (`herdr-draw/boards/*.excalidraw`, `agent-boards-mobile/links.sqlite`). Copy before use; never modify; **never commit** (links.sqlite holds tokens). |
| Live sidecar on :3077 | Started earlier from the Herdr checkout (`~/Codes/Personal/herdr-agent-diagram`), unsupervised. You own :3077: stop it (by PID) when you install the systemd service in eng-2xt.1.6. For tests use random free ports and temp state dirs. |
| Engine overrides today | `CANVAS_SIDECAR_PORT`, `HERDR_DRAW_BOARDS`, `HERDR_DRAW_LOGS`, `HERDR_APP_HOME` (replaced by the config file in eng-2xt.1.7) |

## Git

- Integration branch: `abhirup/base-platform` (cut from `abhirup/mobile-boards`). Never push to `main`, never force-push, never rewrite pushed history.
- One branch per issue: `abhirup/base/<issue-id>`, in its own worktree: `git worktree add ../excalidraw-engine.wt/<issue-id> -b abhirup/base/<issue-id> abhirup/base-platform`. Run the project setup in it (`bun install && (cd mobile && bun install && bun run build)`).
- Commit small and often; push the issue branch at least every hour of work and before any risky step.
- When the issue is done: rebase on `abhirup/base-platform` if needed, run the full gate (below), `git merge --no-ff` into `abhirup/base-platform`, push, remove the worktree.
- Commit message trailer: `Co-Authored-By: <your model> <noreply@anthropic.com>`.
- Never commit: tokens, URL fragments with tokens, `links.sqlite`, the Mac snapshot, `architecture/invite`, build output.
- Public repos (herdr-canvas-mod, ExcalidrawZ fork): out of scope. If you must touch them, no hostnames or IPs.

## Beads loop

omarchy is the only Beads writer during the run.

```bash
bd dolt pull
bd ready --label auto-run          # pick the lowest P, then lowest id
bd show <id>                       # description + acceptance criteria
bd update <id> --claim
# … work in the issue worktree …
bd close <id> --reason "<what changed, commit sha, how the acceptance criteria were checked>"
bd dolt push
```

- An issue is done only when every line of its acceptance criteria is met and checked by a command you ran. Put the evidence in the close reason.
- Phase gates ("Phase N exit check") close only when the phase epic's exit criteria hold. Every issue of the next phase depends on the gate.
- New work found along the way: `bd create … --parent <phase epic> -l agent-boards,plan,stage-bN,auto-run --acceptance "…"`, and wire `bd dep add` if it blocks something. Bugs outside the run's scope: create without `auto-run`.

## Definition of done (every issue)

1. Acceptance criteria met, each checked.
2. `bun run check` green in the worktree (typecheck + all tests). Lint with biome once CI has it.
3. For anything the viewer or the network path touches: the browser smoke passes against the **tailnet address** (`http://100.66.99.67:<port>/…` or `http://omarchy.tail5d69e.ts.net:<port>/…`), not only localhost. localhost is a secure context and hides plain-HTTP failures.
4. README/docs updated when behaviour or commands change.
5. Merged into `abhirup/base-platform`, pushed, CI green there once CI exists (`gh run list --branch abhirup/base-platform -L1`).

## Order and parallelism

`bd ready --label auto-run` gives the order. Phase 0 starts with eng-2xt.1.2, 1.3, 1.4, 1.10 and 1.13 ready. eng-2xt.1.14 (plain-Tailscale addressing) waits for the config file (1.7) and the browser harness (1.15).

Work one issue at a time by default. You may run up to two issues in parallel (sub-agents, separate worktrees) only when they touch disjoint files; merge one, rebase the other. Don't parallelise inside Phase 1's core chain (B1-01 → B1-05) or Phase 2's protocol chain (B2-01 → B2-08).

## When stuck

- Time-box: after two failed approaches or about two hours on one obstacle, stop digging.
- Record it: `bd update <id> --append-notes "<what failed, what you tried, evidence>"`. If it needs an owner decision, `bd create "Decision: …" -t decision --parent eng-2xt.19 -l needs-owner` with the options and the default you took, then continue on that default.
- If the issue truly cannot proceed: `bd update <id> --status blocked`, file the blocker as an issue, and move to the next ready item.
- If tooling gets in the way, log it: `gripe against <target> "<what happened>"`.
- Never wait for a reply, never ask the owner in chat.

## Don'ts

- No `tailscale serve`/`funnel`, no Tailscale ACL or config changes, no firewall or system settings. User-level systemd units for this service are fine.
- Don't bind to `0.0.0.0`. Bind 127.0.0.1 plus the Tailscale IPv4.
- Don't delete or move the owner's data in `~/.local/state/herdr-draw`; copy it.
- Don't kill processes with `pkill -f` patterns; use PIDs.
- Don't spawn Fable models. Don't create new T3 threads; sub-agents only.
- No auth, tokens, roles or TLS work beyond what an issue's acceptance criteria require.

## Progress log and stopping

- Append one short entry to `docs/RUN-LOG.md` on `abhirup/base-platform` after each closed phase gate and whenever you stop: date, issues closed, gates passed, open blockers, `needs-owner` decisions.
- Stop when every `auto-run` issue is closed, or when `bd ready --label auto-run` is empty and everything left is blocked. Final report: phases done, evidence for each gate, blockers, decisions taken on defaults, and how the owner opens a board (`http://omarchy:3077/`).
