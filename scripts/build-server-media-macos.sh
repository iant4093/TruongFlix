#!/bin/bash
# Build the complete server decoder, encoder and subtitle renderer. All
# non-system libraries are static and the matching source travels in the ZIP.
set -euo pipefail
[[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ]]
out=${1:?Pass an output directory for the tools and sources}
mkdir -p "$out/ffmpeg" "$out/licenses/media"
out=$(cd "$out" && pwd)
sources="$out/licenses/media"
cp "$0" "$(dirname "$0")/media-versions.json" "$sources/"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
prefix="$work/static"
jobs=${JOBS:-$(sysctl -n hw.ncpu)}
export MACOSX_DEPLOYMENT_TARGET=15.0
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
export CFLAGS="-O2 -mmacosx-version-min=15.0" CXXFLAGS="-O2 -mmacosx-version-min=15.0"
export LIBTOOLIZE=glibtoolize

source_archive() {
  local name=$1 file=$2 url=$3 hash=$4
  if [[ ! -f "$sources/$file" ]]; then
    curl -fsSL --retry 3 --max-time 180 -o "$work/download" "$url"
    echo "$hash  $work/download" | shasum -a 256 -c -
    mv "$work/download" "$sources/$file"
  fi
  echo "$hash  $sources/$file" | shasum -a 256 -c -
  mkdir "$name"
  tar -xf "$sources/$file" -C "$name" --strip-components=1
}

source_archive x264 'x264-b35605ac.tar.gz' 'https://code.videolan.org/videolan/x264/-/archive/b35605ace3ddf7c1a5d67a2eb553f034aef41d55/x264-b35605ace3ddf7c1a5d67a2eb553f034aef41d55.tar.gz' 'cd71a7515b0e9a012e1ac9b1f8415bebcaf6fc97d4db32286642ac4c0fbe24f9'
source_archive zimg 'zimg-3.0.6.tar.gz' 'https://codeload.github.com/sekrit-twc/zimg/tar.gz/refs/tags/release-3.0.6' 'be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577'
source_archive libass 'libass-0.17.5.tar.xz' 'https://github.com/libass/libass/releases/download/0.17.5/libass-0.17.5.tar.xz' '2dca25c0e0c837ddf00b52011b3f82cac1e4ddd3ad018227806b0c2288864acc'
source_archive dav1d 'dav1d-1.5.4.tar.bz2' 'https://code.videolan.org/videolan/dav1d/-/archive/1.5.4/dav1d-1.5.4.tar.bz2' '2abfb0c89212e6e4733a54e0ae509ec00a5b845a6360946f918806e14aedb011'
source_archive harfbuzz 'harfbuzz-15.0.0.tar.xz' 'https://github.com/harfbuzz/harfbuzz/releases/download/15.0.0/harfbuzz-15.0.0.tar.xz' '968536e9abd782f07f7954044c0c4020199fcdd39b41d221ec42d2a3be4a44df'
source_archive freetype 'freetype-2.15.0.tar.xz' 'https://downloads.sourceforge.net/project/freetype/freetype2/2.15.0/freetype-2.15.0.tar.xz' '93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5'
source_archive fribidi 'fribidi-1.0.17.tar.xz' 'https://github.com/fribidi/fribidi/releases/download/v1.0.17/fribidi-1.0.17.tar.xz' '6949dcde27d41cebad1fd741fcafc36d55a1020d2d872d4a6eb3914caabbada2'
source_archive lame 'lame-4.0.tar.gz' 'https://downloads.sourceforge.net/project/lame/lame/4.0/lame-4.0.tar.gz' '3df5124d5ad3a98312ffd7ba6a9b36230e4f8a3e66d3ce0f425e336c32d216eb'
read -r archive digest < <(python3 -c '
import json, sys
pin = json.load(open(sys.argv[1]))["ffmpeg"]
print("ffmpeg-" + pin["version"] + ".tar.xz", pin["sha256"])
' "$sources/media-versions.json")
source_archive ffmpeg "$archive" "https://ffmpeg.org/releases/$archive" "$digest"

build_library() {
  local project=$1
  shift
  meson setup "$project/out" "$project" --prefix "$prefix" --libdir lib --default-library static \
    --buildtype release --auto-features disabled --wrap-mode nodownload "$@"
  meson compile -C "$project/out" -j "$jobs"
  meson install -C "$project/out" --no-rebuild
}

(
  cd lame
  ac_cv_prog_cc_c23=no CFLAGS="$CFLAGS -Wno-implicit-function-declaration" ./configure \
    --prefix="$prefix" --disable-shared --enable-static --disable-frontend --disable-decoder --disable-debug
  make -j"$jobs"
  make install
)
build_library dav1d -Denable_tools=false -Denable_tests=false
build_library freetype -Dharfbuzz=disabled -Dzlib=internal -Dmmap=enabled
build_library fribidi -Ddocs=false -Dbin=false -Dtests=false
build_library harfbuzz -Dfreetype=enabled -Dtests=disabled -Dutilities=disabled -Dsubset=disabled \
  -Draster=disabled -Dvector=disabled -Dgpu=disabled
build_library libass -Dcoretext=enabled -Dasm=enabled
(
  cd x264
  ./configure --prefix="$prefix" --enable-static --disable-cli --disable-opencl --enable-pic
  make -j"$jobs"
  make install
)
(
  cd zimg
  ./autogen.sh
  ./configure --prefix="$prefix" --disable-shared --enable-static
  make -j"$jobs"
  make install
)
(
  cd ffmpeg
  ./configure --disable-network --disable-autodetect --disable-doc --disable-debug --disable-ffplay \
    --enable-gpl --enable-libx264 --enable-libass --enable-libzimg --enable-libdav1d --enable-libmp3lame \
    --enable-zlib --enable-bzlib --enable-iconv --enable-audiotoolbox --enable-videotoolbox \
    --pkg-config-flags=--static --extra-cflags="-I$prefix/include -mmacosx-version-min=15.0" \
    --extra-ldflags="-L$prefix/lib -mmacosx-version-min=15.0" --extra-libs="-liconv -lc++"
  make -j"$jobs" ffmpeg ffprobe
  cp COPYING.GPLv2 "$sources/FFmpeg-LICENSE.txt"
  for tool in ffmpeg ffprobe; do
    cp "$tool" "$out/ffmpeg/"
    codesign --force --sign - "$out/ffmpeg/$tool"
    "$out/ffmpeg/$tool" -version
  done
)
