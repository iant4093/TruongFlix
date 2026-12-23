#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
tools="$sdk/build-tools/${BUILD_TOOLS:-35.0.0}"
api="$sdk/platforms/android-36/android.jar"
out="${1:-../../dist/TruongFlix-TV.apk}"
version="${TV_VERSION:-4.0.0}"
if ! [[ "$version" =~ ^([1-9][0-9]?)\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,4})$ ]]; then
  echo "Invalid TV_VERSION" >&2
  exit 1
fi
code=$((BASH_REMATCH[1] * 10000000 + BASH_REMATCH[2] * 100000 + BASH_REMATCH[3]))
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/classes" "$temp/res/drawable" "$temp/dex" "$(dirname "$out")"
cp ../../src-tauri/icons/128x128.png "$temp/res/drawable/icon.png"
printf '%s' '<layer-list xmlns:android="http://schemas.android.com/apk/res/android"><item><shape><solid android:color="#141414"/><size android:width="320dp" android:height="180dp"/></shape></item><item><bitmap android:gravity="center" android:src="@drawable/icon"/></item></layer-list>' > "$temp/res/drawable/banner.xml"
"$tools/aapt2" compile --dir "$temp/res" -o "$temp/resources.zip"
"$tools/aapt2" link -I "$api" --manifest AndroidManifest.xml --version-name "$version" --version-code "$code" -o "$temp/base.apk" "$temp/resources.zip"
javac -source 8 -target 8 -bootclasspath "$api:$tools/core-lambda-stubs.jar" -d "$temp/classes" ./*.java
"$tools/d8" --lib "$api" --min-api 21 --output "$temp/dex" "$temp"/classes/app/truongflix/tv/*.class
(cd "$temp/dex" && zip -q "$temp/base.apk" classes.dex)
"$tools/zipalign" -f 4 "$temp/base.apk" "$temp/app.apk"
if [ -z "${TV_KEYSTORE:-}" ]; then
  if [ -n "${TV_RELEASE:-}" ]; then echo "TV signing key is missing" >&2; exit 1; fi
  TV_KEYSTORE="$temp/test.jks"
  export TV_STOREPASS=android
  keytool -genkeypair -keystore "$TV_KEYSTORE" -storepass:env TV_STOREPASS -alias test -keyalg RSA -dname "CN=Local test" -validity 3650
  echo 'Local test signature only. Set TV_KEYSTORE and TV_STOREPASS for installable updates.'
fi
"$tools/apksigner" sign --ks "$TV_KEYSTORE" --ks-pass env:TV_STOREPASS --out "$out" "$temp/app.apk"
"$tools/apksigner" verify --verbose --print-certs "$out" > "$temp/verification"
cat "$temp/verification"
if [ -n "${TV_RELEASE:-}" ]; then
  grep -Fqx 'Signer #1 certificate SHA-256 digest: a9925ac58f2d760b09761bb1f97fcd83528ec14bf67195aa57ed454276cb746f' "$temp/verification"
fi
