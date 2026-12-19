set -eu
cd "$(dirname "$0")"
exec bun command.ts camera "$@"
