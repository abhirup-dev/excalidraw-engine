#!/usr/bin/env bash
set -euo pipefail
export COPYFILE_DISABLE=1
cd "$(dirname "$0")/.."
tag=${1:?expected vX.Y.Z}
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || exit 2
[[ $(bun --version) == "$(cat .bun-version)" ]] || exit 1
# Public builds must agree with the version Android reads from package.json.
if [[ $tag != v0.0.0-* && $tag != "v$(bun -p 'require("./package.json").version')" ]]; then
  echo "Release tag must match package.json" >&2
  exit 2
fi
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
# Archive the stamped source before installing the bridge build dependencies.
tar -C "$stage" -czf "$out/agent-boards-$tag.tar.gz" .
(cd "$stage" && bun install --frozen-lockfile --production --ignore-scripts)
(cd "$stage" && bun build src/excalidrawz/entry.ts --target browser --format iife --outfile "$out/agent-boards-bridge.js")
(cd "$stage" && bun build client/annotations/comments.ts --target browser --format iife --outfile "$out/agent-comments.js")
# Dependency consumers do not install the standalone viewer or its build tooling.
(cd "$stage" && bun -e 'const p=await Bun.file("package.json").json();delete p.scripts;delete p.devDependencies;await Bun.write("package.json",JSON.stringify(p,null,2))' &&
  bun pm pack --ignore-scripts --quiet --filename "$out/engine-$tag.tgz")
cp scripts/install-release.sh "$out/"
(cd "$out" && sha256sum "agent-boards-$tag.tar.gz" install-release.sh agent-boards-bridge.js agent-comments.js "engine-$tag.tgz" > SHA256SUMS)
