#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?expected vX.Y.Z}
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 2
[[ $(bun --version) == "$(cat .bun-version)" ]] || exit 1
mkdir -p "${2:?output directory}"
out=$(cd "$2" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/mobile"
(cd mobile && AGENT_BOARDS_RELEASE_VERSION="${tag#v}" BOARDS_BUILD_DIR="$stage/mobile/dist" bun run build)
cp -R src client cli skills package.json bun.lock .bun-version "$stage/"
cp mobile/{package.json,bun.lock} "$stage/mobile/"
git rev-parse --short HEAD > "$stage/REVISION"
echo "$tag" > "$stage/RELEASE"
(cd "$stage" && bun -e 'const p=await Bun.file("package.json").json();p.version=process.argv[1];await Bun.write("package.json",JSON.stringify(p,null,2))' "${tag#v}")
# Build from the stamped package so the bridge advertises the release version.
(cd "$stage" && bun build src/excalidrawz/entry.ts --target browser --format iife --outfile "$out/agent-boards-bridge.js")
tar -C "$stage" -czf "$out/agent-boards-$tag.tar.gz" .
cp scripts/install-release.sh "$out/"
(cd "$out" && sha256sum "agent-boards-$tag.tar.gz" install-release.sh agent-boards-bridge.js > SHA256SUMS)
