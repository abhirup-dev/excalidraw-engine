set -eu
cd "$(dirname "$0")"
exec bun command.ts add "$1"
