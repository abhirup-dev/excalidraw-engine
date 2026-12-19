#!/usr/bin/env bash
set -euo pipefail
tag=$1
dir=$(cd "$2" && pwd)
home=$(mktemp -d)
export AGENT_BOARDS_INSTALL_DIR="$home/app" AGENT_BOARDS_NO_SERVICE=1
trap 'if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi; rm -rf "$home"' EXIT
cd "$home"
"$dir/install-release.sh" install "$tag"
app="$home/app/current"
[[ $(bun "$app/cli/board.ts" --version) == "${tag#v}" ]]
export AGENT_BOARDS_CONFIG="$home/config.toml" AGENT_BOARDS_STATE_DIR="$home/state" AGENT_BOARDS_STORE_DIR="$home/store" AGENT_BOARDS_LISTEN=127.0.0.1 CANVAS_SIDECAR_PORT=0
bun "$app/src/sidecar/main.ts" >"$home/log" 2>&1 &
pid=$!
for i in {1..100}; do
  if ! kill -0 "$pid"; then cat "$home/log"; exit 1; fi
  if [[ -s "$home/store/.engine.lock" ]]; then
    port=$(bun -e 'console.log((await Bun.file("store/.engine.lock").json()).port)')
    if [[ "$port" != 0 ]] && curl -fsS "http://127.0.0.1:$port/health" >/dev/null; then break; fi
  fi
  sleep .1
done
export BOARD_URL="http://127.0.0.1:$port"
bun "$app/cli/board.ts" create --board smoke
bun "$app/cli/board.ts" add '{"type":"rectangle","x":0,"y":0}' --board smoke
curl -fsS "$BOARD_URL/viewer.js" -o /dev/null
kill "$pid"; wait "$pid" || true; unset pid
mv "$app" "$home/previous"
ln -s "$home" "$app"
"$dir/install-release.sh" rollback "$tag"
[[ $(readlink "$app") == "$(readlink "$home/previous")" ]]
