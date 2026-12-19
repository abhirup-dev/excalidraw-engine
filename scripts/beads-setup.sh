#!/usr/bin/env bash
# Set up the Beads issue database on a fresh clone of this repo (a second machine, a new checkout).
# Safe to re-run: an existing database that holds issues is never moved or rewritten.
#
#   scripts/beads-setup.sh [--hooks] [repo-dir]
#
#   --hooks   also point git at the tracked Beads hooks (git config core.hooksPath .beads/hooks)
#   repo-dir  the clone to set up (default: the git top level of the current directory)
#
# What it does, in order:
#   1. checks bd is installed and the clone has a tracked .beads/ (config.yaml + metadata.json);
#   2. checks the git remote carries refs/dolt/data (where the issue database is synced);
#   3. if .beads/embeddeddolt exists but holds no issues (left by `bd init` or an earlier failed attempt),
#      moves it aside to .beads/embeddeddolt-empty-<timestamp>.corrupt.backup (git-ignored), never deletes it;
#   4. runs `bd bootstrap --yes`, which clones the database from sync.remote;
#   5. makes sure the Dolt remote `origin` exists (adding it with --allow-git-origin if bootstrap did not);
#   6. verifies with `bd stats` and `bd ready`.
# It never runs `bd init`, `bd dolt push`, or any write to issues. See docs/BEADS.md.
set -euo pipefail

hooks=0
repo=""
for arg in "$@"; do
  case "$arg" in
    --hooks) hooks=1 ;;
    -h | --help)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "beads-setup: unknown flag $arg" >&2
      exit 2
      ;;
    *) repo="$arg" ;;
  esac
done

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() {
  printf 'beads-setup: %s\n' "$*" >&2
  exit 1
}

# 1. bd and the tracked .beads/
if ! command -v bd >/dev/null 2>&1; then
  die "bd is not on PATH. Install beads (on omarchy it comes from mise: export PATH=\$HOME/.local/share/mise/shims:\$PATH), then re-run."
fi
say "bd: $(bd --version)"

if [ -z "$repo" ]; then
  repo=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git checkout; pass the repo dir"
fi
cd "$repo"
[ -f .beads/config.yaml ] && [ -f .beads/metadata.json ] ||
  die "$PWD has no tracked .beads/ (config.yaml, metadata.json). Check out a branch that has it, e.g. git switch abhirup/base-platform"
chmod 700 .beads # bd warns on 0755

# 2. the git remote must carry the Dolt data ref
remote_url=$(sed -n 's/^[[:space:]]*remote:[[:space:]]*"\{0,1\}\([^"]*\)"\{0,1\}[[:space:]]*$/\1/p' .beads/config.yaml | head -n1)
[ -n "$remote_url" ] || die ".beads/config.yaml has no sync.remote"
say "sync.remote: $remote_url"
if ! git ls-remote --exit-code origin refs/dolt/data >/dev/null 2>&1; then
  die "git origin has no refs/dolt/data (or is unreachable). Check 'git ls-remote origin refs/dolt/data' and your git credentials."
fi

issue_total() {
  bd stats --json 2>/dev/null | sed -n 's/.*"total_issues":[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n1
}

# 3 + 4. bootstrap unless a populated database is already here
if [ -d .beads/embeddeddolt ]; then
  total=$(issue_total)
  if [ -n "$total" ] && [ "$total" -gt 0 ]; then
    say "database already set up ($total issues); skipping bootstrap"
    skip_bootstrap=1
  else
    aside=".beads/embeddeddolt-empty-$(date +%Y%m%d-%H%M%S).corrupt.backup"
    say "moving empty database aside: .beads/embeddeddolt -> $aside"
    mv .beads/embeddeddolt "$aside"
    skip_bootstrap=0
  fi
else
  skip_bootstrap=0
fi

if [ "$skip_bootstrap" -eq 0 ]; then
  say "bd bootstrap --yes"
  bd bootstrap --yes
fi

# 5. Dolt remote for later bd dolt pull / push
if ! bd dolt remote list 2>/dev/null | grep -q '^origin[[:space:]]'; then
  say "adding Dolt remote origin"
  bd dolt remote add origin "$remote_url" --allow-git-origin
fi

if [ "$hooks" -eq 1 ]; then
  say "git config core.hooksPath .beads/hooks"
  git config core.hooksPath .beads/hooks
fi

# 6. verify
total=$(issue_total)
[ -n "$total" ] && [ "$total" -gt 0 ] || die "bootstrap finished but bd sees no issues; see docs/BEADS.md (troubleshooting)"
say "bd stats"
bd stats
say "bd ready (first 10)"
bd ready --limit 10
say "done: $total issues. Pull before claiming work: bd dolt pull"
