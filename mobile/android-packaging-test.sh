#!/usr/bin/env bash
# Run with the same SDK/JDK as bun run apk. Builds and inspects APKs without installing them.
set -euo pipefail
cd "$(dirname "$0")"
unset BOARDS_ANDROID_PUBLIC BOARDS_ANDROID_TAILNET_SUFFIX BOARDS_ANDROID_EMULATOR_ALIAS
sdk="${ANDROID_HOME:-}"
if [[ -f android/local.properties ]]; then
  sdk="$(sed -n 's/^sdk.dir=//p' android/local.properties)"
fi
aapt="${sdk:?set ANDROID_HOME}/build-tools/35.0.0/aapt"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
app_id=dev.abhirup.agentboards
version="$(bun -e 'console.log((await Bun.file("../package.json").json()).version)')"
network=res/xml/tailnet_network_security.xml

verify_apk() {
  local variant="$1" id="$2" scheme="$3" suffix="${4:-}" alias="${5:-}"
  local apk="android/app/build/outputs/apk/$variant/app-$variant.apk"
  if [[ $suffix == ts.net ]]; then
    apk="android/app/build/outputs/apk/tailnet/app-tailnet-unsigned.apk"
  elif [[ $variant == release ]]; then
    apk="android/app/build/outputs/apk/release/app-release-unsigned.apk"
  fi
  "$aapt" dump badging "$apk" > "$tmp/badging"
  test "$(sed -n "s/^package: name='\([^']*\)'.*/\1/p" "$tmp/badging")" = "$id"
  test "$(sed -n "s/^package: .* versionName='\([^']*\)'.*/\1/p" "$tmp/badging")" = "$version"
  unzip -p "$apk" assets/capacitor.config.json | bun -e '
    import assert from "node:assert/strict";
    const config = JSON.parse(await Bun.stdin.text());
    const [id, scheme] = process.argv.slice(1);
    assert.equal(config.appId, id);
    assert.equal(config.server?.hostname ?? "localhost", "localhost");
    assert.equal(config.server?.androidScheme ?? "https", scheme);
    assert.equal(config.server?.url, undefined);
    assert.equal(config.server?.cleartext ?? false, false);
    assert.equal(config.android?.allowMixedContent ?? false, false);
  ' "$id" "$scheme"

  unzip -oq "$apk" 'assets/public/*' -d "$tmp/$variant"
  diff -qr -x cordova.js -x cordova_plugins.js dist "$tmp/$variant/assets/public"

  if rg -q -F 'agentboards:review:v1:' "$tmp/$variant/assets/public" -g '*.js'; then
    echo "Mac local-file comment storage leaked into the Android viewer" >&2
    exit 1
  fi

  "$aapt" dump xmltree "$apk" AndroidManifest.xml > "$tmp/manifest"
  rg -q 'android.intent.action.SEND' "$tmp/manifest"
  if rg -q '/boards/' "$tmp/manifest"; then
    echo "Obsolete board path or hard-coded host in $variant" >&2
    return 1
  fi
  if [[ -z $suffix ]]; then
    if rg -q 'networkSecurityConfig|usesCleartextTraffic|android:host' "$tmp/manifest" ||
      unzip -Z1 "$apk" "$network" > /dev/null 2>&1; then
      echo "Unexpected cleartext policy in $variant APK" >&2
      return 1
    fi
    return
  fi
  rg -Fq "*.$suffix" "$tmp/manifest"
  rg -Fq '"/b/"' "$tmp/manifest"
  if [[ $suffix == ts.net ]]; then
    if rg -qx 'application-debuggable' "$tmp/badging"; then
      echo "Public APK must not be debuggable" >&2
      return 1
    fi
  else
    rg -qx 'application-debuggable' "$tmp/badging"
  fi
  rg -q 'android:networkSecurityConfig' "$tmp/manifest"
  if rg -q 'usesCleartextTraffic' "$tmp/manifest"; then
    echo "Unexpected global cleartext setting in $variant APK" >&2
    return 1
  fi
  {
    cat <<TREE
E: network-security-config
E: base-config
A: cleartextTrafficPermitted=(type 0x12)0x0
E: domain-config
A: cleartextTrafficPermitted=(type 0x12)0xffffffff
E: domain
A: includeSubdomains=(type 0x12)0xffffffff
C: "$suffix"
TREE
    if [[ $alias == 1 ]]; then
      cat <<'TREE'
E: domain
A: includeSubdomains=(type 0x12)0x0
C: "10.0.2.2"
TREE
    fi
  } > "$tmp/network"
  local path="$network"
  if [[ $suffix == ts.net ]]; then
    # Android resource optimization shortens the XML path in release builds.
    path=$("$aapt" dump --values resources "$apk" | awk -F'"' '/^ +resource .*:xml\/tailnet_network_security:/ {getline; print $2}')
    test -n "$path"
  fi
  "$aapt" dump xmltree "$apk" "$path" | sed -E 's/^ +//; s/ \(line=[0-9]+\)$//' | diff -u "$tmp/network" -
}

BOARDS_ANDROID_PUBLIC=1 bun run apk
verify_apk tailnet "$app_id.tailnet" http ts.net
rm -rf "$tmp/tailnet"
BOARDS_ANDROID_TAILNET_SUFFIX=first-example.ts.net BOARDS_ANDROID_EMULATOR_ALIAS=1 bun run apk
verify_apk tailnet "$app_id.tailnet" http first-example.ts.net 1
rm -rf "$tmp/tailnet"
BOARDS_ANDROID_TAILNET_SUFFIX=example.ts.net bun run apk
verify_apk tailnet "$app_id.tailnet" http example.ts.net
bun run apk
verify_apk debug "$app_id" https
(cd android && BOARDS_ANDROID_TAILNET_SUFFIX=example.ts.net BOARDS_ANDROID_EMULATOR_ALIAS=1 ./gradlew :app:assembleRelease)
verify_apk release "$app_id" https

reject() {
  local expected="$1"
  shift
  if (cd android && env "$@" ./gradlew :app:assembleTailnet --dry-run) > "$tmp/reject" 2>&1; then
    echo "Tailnet build unexpectedly accepted $*" >&2
    return 1
  fi
  rg -Fq "$expected" "$tmp/reject" || { cat "$tmp/reject" >&2; return 1; }
}
reject "task 'assembleTailnet'"
for suffix in '' ts.net '*.ts.net' 'host.example.ts.net' 'https://example.ts.net' 'example.ts.net:3077' 'example.ts.net</domain>'; do
  reject 'BOARDS_ANDROID_TAILNET_SUFFIX must be' "BOARDS_ANDROID_TAILNET_SUFFIX=$suffix"
done
reject 'BOARDS_ANDROID_EMULATOR_ALIAS requires' BOARDS_ANDROID_EMULATOR_ALIAS=1
reject 'BOARDS_ANDROID_EMULATOR_ALIAS requires' BOARDS_ANDROID_TAILNET_SUFFIX=example.ts.net BOARDS_ANDROID_EMULATOR_ALIAS=0
reject 'Public APK must not include' BOARDS_ANDROID_PUBLIC=1 BOARDS_ANDROID_TAILNET_SUFFIX=example.ts.net
echo "Android packaging checks passed"
