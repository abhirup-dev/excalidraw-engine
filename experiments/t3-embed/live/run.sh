set -eu
umask 077
cd "$(dirname "$0")"
export AGENT_BOARDS_BOARDS_DIR="$PWD/data" AGENT_BOARDS_STATE_DIR="$PWD/state" AGENT_BOARDS_STORE_DIR="$PWD/store"
export AGENT_BOARDS_LINKS_DB="$PWD/state/links.sqlite" AGENT_BOARDS_CONFIG="$PWD/config.toml"
export AGENT_BOARDS_LISTEN=127.0.0.1 AGENT_BOARDS_PORT=19847
exec bun run.ts
