#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
bun run build --native
./node_modules/.bin/cap sync android
cd android
./gradlew :app:assembleDebug
sdk="${ANDROID_HOME:-}"
if [[ -f local.properties ]]; then
  sdk="$(sed -n 's/^sdk.dir=//p' local.properties)"
fi
apk=app/build/outputs/apk/debug/app-debug.apk
tools="$sdk/build-tools/35.0.0"
signature="$("$tools/apksigner" verify --print-certs "$apk")"
digest="$(printf '%s\n' "$signature" | awk '/Signer #1 certificate SHA-256 digest:/{print $NF}')"
[[ "$digest" =~ ^[0-9a-fA-F]{64}$ ]]
for asset in viewer.js viewer.css index.html; do
  unzip -p "$apk" "assets/public/$asset" | cmp - "../dist/$asset"
done
mkdir -p ../.well-known
bun -e 'const fingerprint=process.argv[1].toUpperCase().match(/../g).join(":");console.log(JSON.stringify([{relation:["delegate_permission/common.handle_all_urls"],target:{namespace:"android_app",package_name:"dev.abhirup.agentboards",sha256_cert_fingerprints:[fingerprint]}}],null,2))' "$digest" > ../.well-known/assetlinks.json
echo "$PWD/$apk"
