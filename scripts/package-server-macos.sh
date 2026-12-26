#!/bin/bash
# Package an Apple silicon server using the same web files as Windows and Linux.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)-$(uname -m)" = Darwin-arm64 && ${TF_SERVER_VERSION:-} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage="$work/TruongFlix Server"
runtime="$stage/runtime"
mkdir -p "$runtime" packages
cp server/target/release/truongflix-server "$runtime/"
cp server/macos/Server.sh server/README.md LICENSE "$stage/"
ditto dist "$runtime/dist"
ditto src-tauri/bin/trailer-runtime "$runtime/trailers"
ditto src-tauri/bin/licenses "$stage/licenses"
ditto server-media/ffmpeg "$runtime/ffmpeg"
ditto server-media/licenses "$stage/licenses"
test -s "$runtime/dist/remote.html"
test -s "$stage/licenses/media/FFmpeg-LICENSE.txt"

launcher() {
  local file="$stage/$1.command"
  # The path and arguments are evaluated when the user opens the launcher.
  # shellcheck disable=SC2016
  printf '#!/bin/bash\nexec /bin/bash "$(dirname "$0")/Server.sh" %s "$@"\n' "$2" > "$file"
  chmod 755 "$file"
  /bin/bash -n "$file"
}
launcher Start Start
launcher "Import Desktop Backup" Import
launcher "Install Service" Install
launcher "Remove Service" Remove

codesign --force --sign - "$runtime/truongflix-server"
for name in truongflix-server ffmpeg/ffmpeg ffmpeg/ffprobe trailers/yt-dlp trailers/deno; do
  tool="$runtime/$name"
  test -x "$tool"
  codesign --verify --strict "$tool"
  lipo "$tool" -verify_arch arm64
  # External dependencies would silently work on a developer's Mac.
  otool -L "$tool" | awk '/^[[:space:]]/ && !/^[[:space:]]*\/(System\/Library|usr\/lib)\// {print;bad=1} END{exit bad}'
  xcrun vtool -show-build "$tool" | awk '/minos/ {seen=1; if ($2+0 > 15) bad=1} END{exit !seen || bad}'
done
test "$("$runtime/truongflix-server" --version)" = "TruongFlix Server $TF_SERVER_VERSION"
archive="$PWD/packages/TruongFlix-Server-macOS-arm64.zip"
(cd "$work" && /usr/bin/zip -qry package.zip "TruongFlix Server")
/usr/bin/unzip -tq "$work/package.zip"
mv "$work/package.zip" "$archive"
echo "$TF_SERVER_VERSION" > packages/version-server-macOS.txt
