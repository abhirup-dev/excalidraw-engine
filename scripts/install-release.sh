#!/usr/bin/env bash
# Install a checksummed archive or switch to a previously installed version.
set -euo pipefail
usage() {
  echo "Usage: install-release.sh install [--integrate] vX.Y.Z | rollback vX.Y.Z" >&2
  exit 2
}
action=${1:-}
integrate=0
tag=""
shift || true
for arg in "$@"; do
  case "$arg" in
    --integrate)
      [[ $action == install ]] || usage
      integrate=1
      ;;
    -*)
      usage
      ;;
    *)
      [[ -z $tag ]] || usage
      tag=$arg
      ;;
  esac
done
[[ $action == install || $action == rollback ]] || usage
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || usage
root=${AGENT_BOARDS_INSTALL_DIR:-$HOME/.local/share/agent-boards}
# Links always target current. Never replace a path owned by the user.
integration_links() {
  bun -e '
    import {existsSync, lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync} from "node:fs";
    import {join, dirname, resolve} from "node:path";
    const [root,mode] = process.argv.slice(1);
    const home = process.env.HOME;
    const links = [[join(home,".local/bin/board"), "cli/board.ts"]];
    for (const dir of [".agents",".claude",".codex"]) {
      if (existsSync(join(home,dir))) links.push([join(home,dir,"skills/excalidraw-live"), "skills/excalidraw-live"]);
    }
    for (const [path,rel] of links) {
      const target = resolve(root,"current",rel);
      const parent = dirname(path);
      const blocked = [dirname(parent),parent].some(dir =>
        lstatSync(dir,{throwIfNoEntry:false}) && !statSync(dir,{throwIfNoEntry:false})?.isDirectory()
      );
      const info = !blocked && lstatSync(path,{throwIfNoEntry:false});
      if (info && info.isSymbolicLink() && readlinkSync(path) === target) continue;
      if (info || blocked) {
        console.error("Integration conflict: refusing to overwrite", path);
        process.exit(1);
      }
      if (mode === "install") {
        mkdirSync(parent,{recursive:true});
        symlinkSync(target,path);
      }
    }
  ' "$root" "$1"
}
if [[ $integrate == 1 ]]; then
  [[ ${HOME:-} == /* ]] || usage
  integration_links check
fi
mkdir -p "$root/versions"
root=$(cd "$root" && pwd)
dest="$root/versions/$tag"
stage=$(mktemp -d "$root/.stage.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
if [[ $integrate == 1 && -L "$root/current" && $(readlink "$root/current") == "$dest" ]]; then
  test -x "$dest/cli/board.ts"
  test -f "$dest/skills/excalidraw-live/SKILL.md"
  integration_links install
  exit 0
fi
case "$action" in
  install)
    dir=$(cd "$(dirname "$0")" && pwd)
    archive="agent-boards-$tag.tar.gz"
    checksum=(sha256sum)
    if ! command -v sha256sum >/dev/null; then checksum=(shasum -a 256); fi
    (cd "$dir" && awk -v name="$archive" '$2==name' SHA256SUMS | "${checksum[@]}" -c -)
    [[ ! -e "$dest" ]] || { echo "Already installed. Use rollback $tag" >&2; exit 1; }
    mkdir "$stage/package"
    tar -xzf "$dir/$archive" -C "$stage/package"
    (
      cd "$stage/package"
      [[ $(cat RELEASE) == "$tag" && $(bun --version) == "$(cat .bun-version)" ]]
      bun install --frozen-lockfile --production --ignore-scripts
      test -s mobile/dist/viewer.js
      if [[ $integrate == 1 ]]; then
        test -x cli/board.ts
        test -f skills/excalidraw-live/SKILL.md
      fi
      bun cli/board.ts --version
    )
    mv "$stage/package" "$dest"
    ;;
  rollback) test -f "$dest/RELEASE" ;;
  *) usage ;;
esac
[[ $(bun --version) == "$(cat "$dest/.bun-version")" ]]
# A rollback cannot undo a database migration. Inspect the target's own
# schema support against the configured store without opening it for writes.
schema_check() (
  cd "$1" || exit 1
  bun -e '
    import {Database} from "bun:sqlite";
    import {join} from "node:path";
    import {runtimeConfig} from "./src/config.ts";
    import {SCHEMA_VERSION,userVersion} from "./src/core/schema.ts";
    const path=join(runtimeConfig().storeDir,"boards.db");
    if(await Bun.file(path).exists()){
      const db=new Database(path,{readonly:true});
      try {
        const actual=userVersion(db);
        if(actual>SCHEMA_VERSION)throw Error("Store schema "+actual+" exceeds target schema "+SCHEMA_VERSION+". Keep the current release or restore a compatible backup separately.");
      } finally {db.close()}
    }'
)
schema_check "$dest"
# Boot on a disposable loopback port before changing the selected build.
# Resolve before isolating HOME, where a version manager cannot find its installation.
bun_bin=$(bun -p 'process.execPath')
env -i HOME="$stage" PATH="$PATH" AGENT_BOARDS_CONFIG="$stage/config.toml" AGENT_BOARDS_STATE_DIR="$stage/state" AGENT_BOARDS_STORE_DIR="$stage/store" AGENT_BOARDS_PORT=0 AGENT_BOARDS_LISTEN=127.0.0.1 \
  "$bun_bin" "$dest/src/sidecar/main.ts" >"$stage/probe.log" 2>&1 &
probe=$!
stop_probe() { kill "$probe" 2>/dev/null || true; wait "$probe" || true; }
trap 'stop_probe; rm -rf "$stage"' EXIT
ready=0
for i in {1..100}; do
  kill -0 "$probe" 2>/dev/null || break
  if [[ -s "$stage/store/.engine.lock" ]] && bun -e '
    const port=(await Bun.file(process.argv[1]).json()).port;
    if(!Number.isInteger(port)||port<=0)process.exit(1);
    const h=await (await fetch("http://127.0.0.1:"+port+"/v2/health",{signal:AbortSignal.timeout(1000)})).json();
    process.exit(h.version===process.argv[2] && h.pid===Number(process.argv[3])?0:1)' "$stage/store/.engine.lock" "${tag#v}" "$probe"; then ready=1; break; fi
  sleep .1
done
if [[ $ready != 1 ]]; then cat "$stage/probe.log" >&2; exit 1; fi
stop_probe
trap 'rm -rf "$stage"' EXIT
if [[ ${AGENT_BOARDS_NO_SERVICE:-0} != 1 ]]; then
  (cd "$dest" && bun -e 'import {activateRelease} from "./src/daemon/service.ts"; if(typeof activateRelease!=="function") throw Error("Target lacks verified service activation")')
fi
if [[ ${AGENT_BOARDS_NO_SERVICE:-0} != 1 ]]; then
  (cd "$dest" && bun -e '
    import * as svc from "./src/daemon/service.ts";
    import {runtimeConfig} from "./src/config.ts";
    if(svc.captureService){
      const port=runtimeConfig().port;
      const previous=await svc.captureService(port);
      if(previous)await Bun.write(process.argv[1],JSON.stringify({...previous,port}));
    }' "$stage/service.json")
fi
recover_service() (
  cd "$dest" || exit 1
  bun -e '
    import {recoverService} from "./src/daemon/service.ts";
    import {SCHEMA_VERSION} from "./src/core/schema.ts";
    const saved=await Bun.file(process.argv[1]).json();
    if(!Number.isInteger(saved.schema)||saved.schema<SCHEMA_VERSION)throw Error("Previous service cannot read selected schema");
    await recoverService(saved,saved.port);' "$stage/service.json"
)
prior=""
if [[ -L "$root/current" ]]; then prior=$(cd "$root/current" && pwd -P); fi
ln -s "$dest" "$stage/current"
bun -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$stage/current" "$root/current"
if [[ ${AGENT_BOARDS_NO_SERVICE:-0} != 1 ]]; then
  if ! (
    cd "$root/current" || exit 1
    AGENT_BOARDS_SERVICE_ROOT="$root/current" bun -e '
      import {activateRelease,currentSpec} from "./src/daemon/service.ts";
      import {runtimeConfig} from "./src/config.ts";
      import {BUILD} from "./src/version.ts";
      const config=runtimeConfig();
      await activateRelease(currentSpec(),config.logsDir,BUILD,config.port);'
  ); then
    echo "Activation failed. Running version unverified. Check /v2/health and service logs." >&2
    # A supervisor may still be starting the target. Never select an older
    # reader if even a pending migration could leave it unable to start.
    if [[ -n "$prior" ]] && schema_check "$prior" &&
      bun -e 'const [old,next]=await Promise.all(process.argv.slice(1).map(p=>import(p+"/src/core/schema.ts")));
        process.exit(old.SCHEMA_VERSION>=next.SCHEMA_VERSION?0:1)' "$prior" "$dest"; then
      ln -s "$prior" "$stage/prior"
      bun -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$stage/prior" "$root/current"
      echo "Restored selection to $prior." >&2
      if [[ -f "$stage/service.json" ]] && recover_service; then
        echo "Previous service restored and verified." >&2
      else
        echo "Previous service unverified. Retry rollback with its tag." >&2
      fi
    elif [[ -z "$prior" && -f "$stage/service.json" ]] && recover_service; then
      echo "Previous checkout service restored and verified." >&2
      if [[ $(readlink "$root/current") == "$dest" ]]; then unlink "$root/current"; fi
    else
      echo "Selection remains $dest. No safe previous reader confirmed. Retry rollback $tag after correcting service errors. Restore a compatible backup before downgrading." >&2
    fi
    exit 1
  fi
fi
if [[ $integrate == 1 ]]; then
  integration_links install
  echo "Linked board under $HOME/.local/bin and the skill for detected agents."
fi
