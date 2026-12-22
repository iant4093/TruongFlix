#!/usr/bin/env bash
set -euo pipefail

# Pin the same arm64 macOS CLI archive used by Amazon's installer.
cli=e5cf4daf73241a1cde399de8525532af6395c750cd1bfc6cf178df00ae625b75
archive="$RUNNER_TEMP/vega.tar.gz"
curl --proto '=https' -fsSL --retry 4 -o "$archive" "https://kepler-static-artifacts.kepler.labcollab.net/e5/$cli"
echo "$cli  $archive" | shasum -a 256 --check
mkdir -p "$HOME/vega/bin"
tar -xzf "$archive" -C "$HOME/vega/bin" vega
export PATH="$HOME/vega/bin:$PATH"
vega sdk config setup --non-interactive
vega sdk install 2.0.15159 --non-interactive

cd tv/vega
npm ci --ignore-scripts
npm pkg set version="$TV_VERSION"
npm run check
# The physical Fire TV CPU uses armv7. aarch64 is the macOS emulator target.
npm run build -- --target armv7 --build-number "$GITHUB_RUN_NUMBER" --build-version "$TV_VERSION"
cd build/armv7-release
jq -e --arg version "$TV_VERSION" --argjson build "$GITHUB_RUN_NUMBER" \
  '.id == "app.truongflix.tv" and .version == $version and .build_number == $build' vpkg-info.json
file=truongflix-tv_armv7.vpkg
for item in bundle/index.hermes.bundle assets/image/icon.png assets/index.html manifest.toml meta-info/signature/digest.json.sig; do
  zstd -qdc "$file" | tar -xOf - "$item" > "$RUNNER_TEMP/check-asset"
  test -s "$RUNNER_TEMP/check-asset"
done
cp "$file" "$GITHUB_WORKSPACE/packages/TruongFlix-Vega.vpkg"
