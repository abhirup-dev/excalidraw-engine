#!/usr/bin/env bash
# Two real packages, a private state directory, no supervisor changes or publication.
set -euo pipefail
tag=$1
dir=$(cd "$2" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
home=$(cd "$(mktemp -d)" && pwd -P)
other=v0.0.0-rollback-probe
[[ $tag != "$other" ]] || other=v0.0.0-rollback-probe2
export AGENT_BOARDS_INSTALL_DIR="$home/app" AGENT_BOARDS_NO_SERVICE=1
export AGENT_BOARDS_CONFIG="$home/config.toml" AGENT_BOARDS_STATE_DIR="$home/state" AGENT_BOARDS_STORE_DIR="$home/store" AGENT_BOARDS_LISTEN=127.0.0.1 AGENT_BOARDS_PORT=0
stop_engine() {
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; unset pid; fi
}
trap 'stop_engine; rm -rf "$home"' EXIT
# The bridge ships beside the archive under the same manifest, which rejects a corrupt copy, and
# the packaged file passes the Mac bridge regression instead of a fresh build.
(cd "$dir" && sha256sum -c SHA256SUMS)
[[ -n $(awk '$2=="agent-boards-bridge.js"' "$dir/SHA256SUMS") ]]
# A checkout build would embed the development version instead of the release.
mkdir "$home/source"
tar -xzf "$dir/agent-boards-$tag.tar.gz" -C "$home/source"
[[ ! -e "$home/source/node_modules" && ! -e "$home/source/mobile/node_modules" ]]
(cd "$home/source" && bun install --frozen-lockfile --production --ignore-scripts)
(cd "$home/source" && bun build src/excalidrawz/entry.ts --target browser --format iife --outfile "$home/rebuilt.js")
(cd "$home/source" && bun build client/annotations/comments.ts --target browser --format iife --outfile "$home/comments.js")
cmp "$home/comments.js" "$dir/agent-comments.js"
mkdir "$home/dependency"
tar -xzf "$dir/engine-$tag.tgz" -C "$home/dependency"
(cd "$home/dependency/package" && bun -e 'const p=await Bun.file("package.json").json();if(p.version!==process.argv[1]||p.scripts||Object.keys(p.bin).join()!=="board")process.exit(1);for(const path of Object.values(p.exports))if(!await Bun.file(path).exists())throw Error(path)' "${tag#v}")
cmp "$home/rebuilt.js" "$dir/agent-boards-bridge.js"
corrupt=$(mktemp -d "$home/corrupt.XXXXXXXX")
cp "$dir"/* "$corrupt/"
echo >> "$corrupt/agent-boards-bridge.js"
if (cd "$corrupt" && sha256sum -c SHA256SUMS >/dev/null 2>&1); then echo "Accepted corrupt bridge" >&2; exit 1; fi
(cd "$root" && MAC_BRIDGE_FILE="$dir/agent-boards-bridge.js" bun test mobile/mac-bridge.test.ts)
"$(dirname "$0")/release.sh" "$other" "$home/other"
# Keep the real Bun binary reachable once HOME moves to the disposable directory.
bun_dir=$(dirname "$(bun -p 'process.execPath')")
export PATH="$bun_dir:$PATH"
export HOME="$home"
mkdir -p "$home/.agents" "$home/.claude"
cd "$home"
app="$home/app/current"
start_engine() {
  bun "$app/src/sidecar/main.ts" >"$home/log" 2>&1 &
  pid=$!
  for i in {1..100}; do
    if ! kill -0 "$pid"; then cat "$home/log"; exit 1; fi
    if [[ -s "$home/store/.engine.lock" ]]; then
      port=$(bun -e 'console.log((await Bun.file("store/.engine.lock").json()).port)')
      export BOARD_URL="http://127.0.0.1:$port"
      if curl -fsS "$BOARD_URL/v2/health" | bun -e 'const h=await Bun.stdin.json(); process.exit(h.version===process.argv[1] && h.pid===Number(process.argv[2])?0:1)' "${1#v}" "$pid"; then return; fi
    fi
    sleep .1
  done
  cat "$home/log"; exit 1
}
"$home/other/install-release.sh" install "$other"
# Without --integrate, no CLI or agent skill links are created.
[[ ! -e "$home/.local/bin/board" && ! -L "$home/.local/bin/board" ]]
[[ ! -e "$home/.agents/skills/excalidraw-live" && ! -L "$home/.agents/skills/excalidraw-live" ]]
[[ ! -e "$home/.claude/skills/excalidraw-live" && ! -L "$home/.claude/skills/excalidraw-live" ]]
[[ ! -e "$home/.codex" ]]
start_engine "$other"
bun "$app/cli/board.ts" create --board smoke
stop_engine
# Reject invalid flags and refuse to clobber unrelated files/links before installing.
if "$dir/install-release.sh" rollback --integrate "$other" 2>/dev/null; then echo "Accepted --integrate on rollback" >&2; exit 1; fi
if "$dir/install-release.sh" install --unknown "$tag" 2>/dev/null; then echo "Accepted unknown flag" >&2; exit 1; fi
assert_conflict_refused() {
  if "$dir/install-release.sh" install --integrate "$tag" 2>"$home/conflict.log"; then
    echo "Accepted integration conflict: $1" >&2; exit 1
  fi
  grep -q "Integration conflict:" "$home/conflict.log" || { cat "$home/conflict.log" >&2; exit 1; }
  [[ ! -e "$home/app/versions/$tag" ]]
  [[ $(readlink "$app") == "$home/app/versions/$other" ]]
}
mkdir -p "$home/.local/bin" "$home/.agents/skills" "$home/.claude/skills" "$home/.codex"
rmdir "$home/.local/bin"
ln -s "$home/missing-dir" "$home/.local/bin"
assert_conflict_refused "dangling bin directory"
rm "$home/.local/bin"
mv "$home/.local" "$home/local-saved"
echo keep >"$home/.local"
assert_conflict_refused "non-directory grandparent"
rm "$home/.local"
mv "$home/local-saved" "$home/.local"
mkdir "$home/.local/bin"
echo "keep" >"$home/.local/bin/board"
assert_conflict_refused "regular board file"
[[ $(cat "$home/.local/bin/board") == "keep" ]]
rm -f "$home/.local/bin/board"
ln -s "$home/unrelated-board" "$home/.local/bin/board"
assert_conflict_refused "unrelated board symlink"
[[ $(readlink "$home/.local/bin/board") == "$home/unrelated-board" ]]
rm -f "$home/.local/bin/board"
ln -s "$home/missing-skill" "$home/.claude/skills/excalidraw-live"
assert_conflict_refused "dangling unrelated skill symlink"
[[ $(readlink "$home/.claude/skills/excalidraw-live") == "$home/missing-skill" ]]
[[ ! -e "$home/.local/bin/board" && ! -L "$home/.local/bin/board" ]]
rm -f "$home/.claude/skills/excalidraw-live"
echo "keep" >"$home/.agents/skills/excalidraw-live"
assert_conflict_refused "regular skill file"
[[ $(cat "$home/.agents/skills/excalidraw-live") == "keep" ]]
rm -f "$home/.agents/skills/excalidraw-live"
echo "keep" >"$home/.codex/skills"
assert_conflict_refused "non-directory skills parent"
[[ $(cat "$home/.codex/skills") == "keep" ]]
rm -rf "$home/.codex" "$home/.claude/skills"
# Existing links through current are stable. A fresh install supplies the others.
ln -s "$app/cli/board.ts" "$home/.local/bin/board"
"$dir/install-release.sh" install --integrate "$tag"
[[ $(readlink "$home/.local/bin/board") == "$app/cli/board.ts" ]]
[[ $(readlink "$home/.agents/skills/excalidraw-live") == "$app/skills/excalidraw-live" ]]
[[ $(readlink "$home/.claude/skills/excalidraw-live") == "$app/skills/excalidraw-live" ]]
[[ ! -e "$home/.codex" ]]
[[ $("$home/.local/bin/board" --version) == "${tag#v}" ]]
test -s "$home/.agents/skills/excalidraw-live/SKILL.md"
test -s "$home/.claude/skills/excalidraw-live/SKILL.md"
rm "$home/.local/bin/board"
"$dir/install-release.sh" install --integrate "$tag"
[[ $(readlink "$home/.local/bin/board") == "$app/cli/board.ts" ]]
start_engine "$tag"
# Give the consumer its own package scope even when TMPDIR is inside the checkout.
mkdir -p consumer/node_modules/@abhirup-dev
echo '{"name":"agent-boards-smoke","private":true}' >consumer/package.json
ln -s "$app" consumer/node_modules/@abhirup-dev/excalidraw-engine
cat >consumer/probe.ts <<'EOF'
import assert from "node:assert/strict";
import {realpathSync} from "node:fs";
import manifest from "@abhirup-dev/excalidraw-engine/package.json";
import {runBoard} from "@abhirup-dev/excalidraw-engine/cli";
import {Session} from "@abhirup-dev/excalidraw-engine/session";
import {ExcalidrawBinding} from "@abhirup-dev/excalidraw-engine/excalidraw-binding";
const root=realpathSync(process.argv[2])+"/";
assert.equal(manifest.version,process.argv[3]);
assert.equal(typeof Session,"function");
assert.equal(typeof ExcalidrawBinding,"function");
for(const key of Object.keys(manifest.exports)){
  const specifier=manifest.name+key.slice(1);
  const path=realpathSync(Bun.resolveSync(specifier,import.meta.dir));
  assert.ok(path.startsWith(root),specifier);
  if(key.endsWith(".css")) assert.ok((await Bun.file(path).text()).length);
  else if(key.endsWith("/comments.ts") || ["./session","./excalidraw-binding","./protocol"].includes(key)) {
    const result=await Bun.build({entrypoints:[path],target:"browser"});
    assert.ok(result.success,result.logs.join("\n"));
  }
  else await import(specifier);
}
assert.equal(await runBoard(["status","--board","smoke","--json"]),0);
console.log("Verified public package exports:",Object.keys(manifest.exports).length);
EOF
(cd consumer && bun probe.ts "$app" "${tag#v}")
"$home/.local/bin/board" add '{"id":"after","type":"rectangle","x":0,"y":0}' --board smoke
curl -fsS "$BOARD_URL/viewer.js" -o /dev/null
stop_engine
# Simulate supervisor failure during fresh install --integrate: no links are created.
mkdir -p "$home/fail-pkg" "$home/fail-dist" "$home/fail-home/.claude"
tar -xzf "$home/other/agent-boards-$other.tar.gz" -C "$home/fail-pkg"
cat > "$home/fail-pkg/src/daemon/service.ts" <<'EOF'
export function currentSpec() { return {}; }
export function activateRelease() { throw Error("simulated install supervisor failure"); }
EOF
tar -C "$home/fail-pkg" -czf "$home/fail-dist/agent-boards-$other.tar.gz" .
cp "$dir/install-release.sh" "$home/fail-dist/"
(cd "$home/fail-dist" && sha256sum "agent-boards-$other.tar.gz" > SHA256SUMS)
if HOME="$home/fail-home" AGENT_BOARDS_INSTALL_DIR="$home/fail-app" AGENT_BOARDS_NO_SERVICE=0 "$home/fail-dist/install-release.sh" install --integrate "$other" 2>"$home/fail-install.log"; then
  echo "Accepted failed install activation" >&2; exit 1
fi
grep -q "simulated install supervisor failure" "$home/fail-install.log"
[[ ! -e "$home/fail-home/.local/bin/board" && ! -L "$home/fail-home/.local/bin/board" ]]
[[ ! -e "$home/fail-home/.claude/skills/excalidraw-live" && ! -L "$home/fail-home/.claude/skills/excalidraw-live" ]]
previous="$home/app/versions/$other"
cp "$previous/src/core/schema.ts" schema.original
echo '/* simulated older reader */' >> "$previous/src/core/schema.ts"
bun -e 'const f=process.argv[1];await Bun.write(f,(await Bun.file(f).text()).replace("SCHEMA_VERSION = MIGRATIONS.length","SCHEMA_VERSION = 1"))' "$previous/src/core/schema.ts"
if "$dir/install-release.sh" rollback "$other"; then echo "Accepted incompatible reader" >&2; exit 1; fi
[[ $(readlink "$app") == "$home/app/versions/$tag" ]]
cp schema.original "$previous/src/core/schema.ts"
mv "$previous/src/sidecar/main.ts" main.original
echo 'throw Error("startup probe failure")' > "$previous/src/sidecar/main.ts"
if "$dir/install-release.sh" rollback "$other"; then echo "Accepted broken engine" >&2; exit 1; fi
[[ $(readlink "$app") == "$home/app/versions/$tag" ]]
mv main.original "$previous/src/sidecar/main.ts"
# Simulate a supervisor failure after the symlink switch, without touching a real service.
cp "$previous/src/daemon/service.ts" service.original
cat > "$previous/src/daemon/service.ts" <<'EOF'
export function currentSpec() { return {}; }
export function activateRelease() { throw Error("simulated supervisor failure"); }
EOF
fail_activation() {
  if AGENT_BOARDS_NO_SERVICE=0 "$dir/install-release.sh" rollback "$other" 2>failure.log; then exit 1; fi
  grep -q "simulated supervisor failure" failure.log
  grep -q "Running version unverified" failure.log
}
fail_activation
[[ $(readlink "$app") == "$home/app/versions/$tag" ]]
[[ $("$home/.local/bin/board" --version) == "${tag#v}" ]]
grep -q "Restored selection" failure.log
cp "$app/src/core/schema.ts" current.original
bun -e 'const f=process.argv[1];await Bun.write(f,(await Bun.file(f).text()).replace("SCHEMA_VERSION = MIGRATIONS.length","SCHEMA_VERSION = 1"))' "$app/src/core/schema.ts"
fail_activation
[[ $(readlink "$app") == "$previous" ]]
[[ $("$home/.local/bin/board" --version) == "${other#v}" ]]
grep -q "No safe previous reader" failure.log
mv current.original "$home/app/versions/$tag/src/core/schema.ts"
mv service.original "$previous/src/daemon/service.ts"
"$dir/install-release.sh" rollback "$other"
[[ $(readlink "$home/.local/bin/board") == "$app/cli/board.ts" ]]
[[ $(readlink "$home/.agents/skills/excalidraw-live") == "$app/skills/excalidraw-live" ]]
[[ $(readlink "$home/.claude/skills/excalidraw-live") == "$app/skills/excalidraw-live" ]]
[[ $(cd "$home/.claude/skills/excalidraw-live" && pwd -P) == "$home/app/versions/$other/skills/excalidraw-live" ]]
[[ $("$home/.local/bin/board" --version) == "${other#v}" ]]
start_engine "$other"
"$home/.local/bin/board" get after --board smoke --json
