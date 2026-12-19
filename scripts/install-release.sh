#!/usr/bin/env bash
# Install a checksummed archive or switch to a previously installed version.
set -euo pipefail
root=${AGENT_BOARDS_INSTALL_DIR:-$HOME/.local/share/agent-boards}
tag=${2:?Usage: install-release.sh install|rollback vX.Y.Z}
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 2
mkdir -p "$root/versions"
root=$(cd "$root" && pwd)
dest="$root/versions/$tag"
stage=$(mktemp -d "$root/.stage.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
case "$1" in
  install)
    dir=$(cd "$(dirname "$0")" && pwd)
    archive="agent-boards-$tag.tar.gz"
    (cd "$dir" && awk -v name="$archive" '$2==name' SHA256SUMS | shasum -a 256 -c -)
    [[ ! -e "$dest" ]] || { echo "Already installed. Use rollback $tag" >&2; exit 1; }
    mkdir "$stage/package"
    tar -xzf "$dir/$archive" -C "$stage/package"
    (
      cd "$stage/package"
      [[ $(cat RELEASE) == "$tag" && $(bun --version) == "$(cat .bun-version)" ]]
      bun install --frozen-lockfile --production --ignore-scripts
      test -s mobile/dist/viewer.js
      bun cli/board.ts --version
    )
    mv "$stage/package" "$dest"
    ;;
  rollback) test -f "$dest/RELEASE" ;;
  *) exit 2 ;;
esac
[[ $(bun --version) == "$(cat "$dest/.bun-version")" ]]
ln -s "$dest" "$stage/current"
bun -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$stage/current" "$root/current"
if [[ ${AGENT_BOARDS_NO_SERVICE:-0} != 1 ]]; then
  AGENT_BOARDS_SERVICE_ROOT="$root/current" bun "$root/current/cli/excalidraw.ts" daemon install
  bun "$root/current/cli/excalidraw.ts" daemon restart
fi
