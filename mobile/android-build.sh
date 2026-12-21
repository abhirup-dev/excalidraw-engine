#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
BOARDS_BUILD_DIR=dist bun run build --native
./node_modules/.bin/cap sync android
cd android
variant=debug
task=Debug
if [[ ${BOARDS_ANDROID_TAILNET_SUFFIX+x} || ${BOARDS_ANDROID_PUBLIC:-} == 1 ]]; then
  # Use a MagicDNS suffix (example.ts.net) and open http://<machine>.example.ts.net:3077/b/<id>.
  # Set BOARDS_ANDROID_EMULATOR_ALIAS=1 only to also allow the Android emulator's host alias.
  variant=tailnet
  task=Tailnet
fi
./gradlew ":app:assemble$task"
sdk="${ANDROID_HOME:-}"
if [[ -f local.properties ]]; then
  sdk="$(sed -n 's/^sdk.dir=//p' local.properties)"
fi
apk="app/build/outputs/apk/$variant/app-$variant.apk"
if [[ ${BOARDS_ANDROID_PUBLIC:-} == 1 ]]; then
  apk="app/build/outputs/apk/tailnet/app-tailnet-unsigned.apk"
fi
tools="$sdk/build-tools/35.0.0"
for asset in viewer.js viewer.css index.html; do
  unzip -p "$apk" "assets/public/$asset" | cmp - "../dist/$asset"
done
if [[ ${BOARDS_ANDROID_PUBLIC:-} == 1 ]]; then
  echo "$PWD/$apk"
  exit 0
fi
signature="$("$tools/apksigner" verify --print-certs "$apk")"
digest="$(printf '%s\n' "$signature" | awk '/Signer #1 certificate SHA-256 digest:/{print $NF}')"
[[ "$digest" =~ ^[0-9a-fA-F]{64}$ ]]
if [[ $variant == debug ]]; then
  mkdir -p ../.well-known
  bun -e 'const fingerprint=process.argv[1].toUpperCase().match(/../g).join(":");console.log(JSON.stringify([{relation:["delegate_permission/common.handle_all_urls"],target:{namespace:"android_app",package_name:"dev.abhirup.agentboards",sha256_cert_fingerprints:[fingerprint]}}],null,2))' "$digest" > ../.well-known/assetlinks.json
fi
echo "$PWD/$apk"
