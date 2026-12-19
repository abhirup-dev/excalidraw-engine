# Beads on more than one machine

Work in this repo is tracked with [Beads](https://github.com/gastownhall/beads) (`bd`, issue prefix `eng`).
This page covers getting the issue database onto a second machine and keeping machines in step.
For day-to-day commands run `bd prime`.

## How it is stored

| What | Where |
|---|---|
| Config (tracked in git) | `.beads/config.yaml`, `.beads/metadata.json`, `.beads/hooks/` |
| Issue database (not in git) | `.beads/embeddeddolt/eng`, an embedded Dolt database (`dolt_mode: embedded`) |
| Sync point | the Dolt ref `refs/dolt/data` on the GitHub remote, next to the git branches |
| Remote URL | `sync.remote` in `.beads/config.yaml`: `git+https://github.com/abhirup-dev/excalidraw-engine.git` |

`sync.remote` is HTTPS (commit e371b86) so any machine with GitHub HTTPS credentials can clone it. A machine
may keep its own SSH Dolt remote pointing at the same repo; that is fine.

`.beads/` is tracked on `abhirup/base-platform` and its branches, not on `main` yet. Check out one of those
branches before setting up.

Git worktrees of a checkout share that checkout's database (`bd where` inside a worktree prints the main
checkout's `.beads`), so you set up once per clone, not per worktree.

## Set up a new machine

Prerequisites:

- `bd` 1.3.4 on `PATH`. On omarchy it comes from mise: `export PATH=$HOME/.local/share/mise/shims:$PATH`.
- GitHub HTTPS credentials for pushing. `gh auth setup-git` installs gh as the git credential helper. Reading
  (clone, bootstrap, pull) works without credentials because the repo is public; `bd dolt push` needs them.

```sh
git clone https://github.com/abhirup-dev/excalidraw-engine.git
cd excalidraw-engine
git switch abhirup/base-platform
scripts/beads-setup.sh            # add --hooks to also run git config core.hooksPath .beads/hooks
```

`scripts/beads-setup.sh` is safe to re-run. It:

1. checks `bd` is installed and the checkout has the tracked `.beads/`;
2. checks `git ls-remote origin refs/dolt/data` finds the Dolt data;
3. if `.beads/embeddeddolt` exists but has no issues, moves it to
   `.beads/embeddeddolt-empty-<timestamp>.corrupt.backup` (git-ignored). It never deletes a database, and it
   leaves a database that has issues alone;
4. runs `bd bootstrap --yes`, which clones the database from `sync.remote` and wires the Dolt remote `origin`;
5. adds the Dolt remote `origin` with `--allow-git-origin` if bootstrap did not;
6. prints `bd stats` and `bd ready --limit 10`, and fails if the database has no issues.

It does not run `bd init`, `bd dolt push`, or any command that writes issues.

The manual equivalent:

```sh
[ -d .beads/embeddeddolt ] && mv .beads/embeddeddolt ".beads/embeddeddolt-empty-$(date +%Y%m%d-%H%M%S).corrupt.backup"
bd bootstrap --yes
bd dolt remote list || true       # expect: origin  git+https://github.com/abhirup-dev/excalidraw-engine.git
bd dolt remote add origin git+https://github.com/abhirup-dev/excalidraw-engine.git --allow-git-origin   # only if missing
bd stats && bd ready
```

Only move `.beads/embeddeddolt` aside when it is empty (`bd stats` shows 0 issues or errors). A database with
issues that were never pushed holds work that exists nowhere else.

### Don'ts on an existing clone

- **Don't run `bd init`.** On a clone that already has `.beads/` it creates a new, unrelated database, stages
  `AGENTS.md`, `CLAUDE.md` and `.beads/`, and edits the tracked `.gitignore`. Those local changes then block
  `git pull` fast-forwards. Use `bd bootstrap`.
- **Don't `bd dolt pull` into a fresh database.** A database made by `bd init` has its own history, so the pull
  fails with `no common ancestor`. The recovery hint names `.beads/dolt`, which is the server-mode path; this
  repo uses embedded mode, where the database is `.beads/embeddeddolt`. Fix: move `.beads/embeddeddolt` aside
  (the script does it) and run `bd bootstrap`.
- **`bd dolt remote add` refuses a URL equal to the git origin** unless you pass `--allow-git-origin`. Here the
  Dolt remote and the git origin are the same repo on purpose, so pass the flag.

## Keeping machines in step

Each machine has its own copy of the database; nothing syncs on its own. The cadence:

| When | Run |
|---|---|
| Starting a session, and before claiming anything | `bd dolt pull` |
| Right after `bd update <id> --claim` | `bd dolt push`, so the other machine sees the claim |
| After every `bd close` (or batch of closes) | `bd dolt push` |
| After creating or editing issues you want visible elsewhere | `bd dolt push` |

One writer at a time where possible: finish and push on one machine before writing on another. Two machines
that both wrote since their last pull can still be merged by Dolt, but edits to the same issue may conflict.
If a push is rejected because the remote moved, run `bd dolt pull`, check `bd show <id>` for anything you
touched, then `bd dolt push` again.

Agents working in worktrees write to the main checkout's database (see above), so one machine with several
worktree agents is still one writer from the remote's point of view. The parent agent that lands work should
be the one that pushes.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Error: no beads database found` | No database yet. Run `scripts/beads-setup.sh`. |
| `no common ancestor` on `bd dolt pull` | Local database was created by `bd init`, not cloned. Move `.beads/embeddeddolt` aside, `bd bootstrap`. |
| `bd dolt remote add` aborts: matches the git origin | Add `--allow-git-origin`. |
| `git pull` refuses to fast-forward after `bd init` | Restore the files `bd init` touched (`git restore --staged --worktree AGENTS.md CLAUDE.md .gitignore .beads`) after checking `git diff` holds nothing of yours. |
| `.beads has permissions 0755` warning | Harmless; `chmod 700 .beads` (the script does it). |
| `bd stats` counts differ between machines | Someone has not pushed, or you have not pulled. `bd dolt pull` on the behind machine, `bd dolt push` on the ahead one. |
| Script fails at `git ls-remote origin refs/dolt/data` | No network, wrong `origin`, or no data pushed yet. Run that command by hand to see the error. |
