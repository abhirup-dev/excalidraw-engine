set -eu
for item in "$@"; do bash push.sh "$item"; sleep 1; done
