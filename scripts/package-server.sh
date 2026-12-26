#!/usr/bin/env bash
# Run "build" on each Linux architecture, then "bundle" with both resulting tarballs.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
container=
process=
cleanup() {
  if [[ -n "$container" ]]; then
    docker logs "$container" || true
    docker rm -fv "$container" >/dev/null || true
  fi
  if [[ -n "$process" ]]; then
    kill "$process" 2>/dev/null || true
    wait "$process" || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

# Check a real sign-in on both the container and the unprivileged archive launch.
probe() {
  local url="http://127.0.0.1:$1"
  curl -fsS --retry 20 --retry-all-errors --retry-delay 1 --max-time 5 "$url/" -o "$tmp/server.html"
  grep -q data-standalone "$tmp/server.html"
  curl -fsS --max-time 15 -H 'Content-Type: application/json' -d '{"code":"174216"}' "$url/api/login" | grep -q '"token"'
}

case "${1:-}" in
  build)
    case "$(uname -m)" in
      x86_64) arch=x64; platform=amd64 ;;
      aarch64 | arm64) arch=arm64; platform=arm64 ;;
      *) echo "Unsupported build architecture" >&2; exit 1 ;;
    esac
    docker build --platform "linux/$platform" --build-arg TF_SERVER_VERSION --iidfile "$tmp/image" -f server/Dockerfile .
    test "$(docker image inspect --format '{{.Architecture}}' "$(cat "$tmp/image")")" = "$platform"
    container=$(docker run -d -p 127.0.0.1:18732:8732 -e TF_CODE=174216 --mount type=tmpfs,destination=/media "$(cat "$tmp/image")")
    probe 18732
    docker exec "$container" sh -ec '
      test "$(id -u)" = 1000
      if command -v node; then exit 1; fi
      # Exercise the HDR, subtitle and H.264 filters used by the player.
      printf "1\n00:00:00,000 --> 00:00:01,000\nExample\n" >/tmp/check.srt
      ffmpeg -v error -f lavfi -i "color=c=blue:size=160x96:rate=4:duration=1,format=yuv420p10le" \
        -vf "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,subtitles=/tmp/check.srt" \
        -pix_fmt yuv420p -c:v libx264 /tmp/check.mp4
      ffprobe -v error -show_entries stream=codec_name,color_transfer /tmp/check.mp4 | grep -Fx "color_transfer=bt709"
      yt-dlp --version
      deno --version
    '

    stage="$tmp/standalone"
    mkdir -p "$stage/bin/$arch" runtimes
    docker cp "$container:/app/." "$stage"
    mv "$stage/truongflix-server" "$stage/trailers" "$stage/bin/$arch/"
    cp server/start.sh "$stage/"
    if [[ -n "${TF_SERVER_VERSION:-}" ]]; then
      test "$("$stage/start.sh" --version)" = "TruongFlix Server $TF_SERVER_VERSION"
    fi
    mkdir "$tmp/media"
    TF_MEDIA="$tmp/media" TF_DATA="$tmp/data" TF_HOST=127.0.0.1 TF_PORT=18733 TF_CODE=174216 \
      "$stage/start.sh" &
    process=$!
    probe 18733

    # Keep executable bits, symlinks and hidden yt-dlp resources through artifact upload.
    files=("bin/$arch")
    if [[ "$arch" = x64 ]]; then files+=(dist licenses); fi
    tar -czf "runtimes/linux-$arch.tar.gz" -C "$stage" "${files[@]}"
    ;;
  bundle)
    mkdir "$tmp/standalone"
    for arch in x64 arm64; do
      tar -xzf "runtimes/linux-$arch.tar.gz" -C "$tmp/standalone"
      for exe in truongflix-server trailers/yt-dlp trailers/deno; do
        test -x "$tmp/standalone/bin/$arch/$exe"
      done
    done
    test -s "$tmp/standalone/dist/remote.html"
    test -s "$tmp/standalone/licenses/deno-LICENSE.md"
    test -s "$tmp/standalone/licenses/yt-dlp-LICENSE.txt"
    cp server/start.sh server/README.md LICENSE "$tmp/standalone/"
    mkdir -p packages
    tar -czf packages/TruongFlix-Server.tar.gz -C "$tmp/standalone" .
    ;;
  *) echo "Usage: $0 build|bundle" >&2; exit 1 ;;
esac
