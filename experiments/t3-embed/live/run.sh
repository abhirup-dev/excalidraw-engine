set -eu
umask 077
cd "$(dirname "$0")"
export HERDR_DRAW_BOARDS="$PWD/data" HERDR_DRAW_LOGS="$PWD/logs" HERDR_APP_HOME="$PWD/home" CANVAS_SIDECAR_PORT=19847
exec timeout 7200 tools/node_modules/@oven/bun-linux-x64/bin/bun run.ts >engine.log 2>&1
