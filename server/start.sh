#!/bin/sh
# Locate the matching binary without changing the working directory. Relative
# media and data paths stay relative to the service's configured working directory.
set -eu
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) arch=x64 ;;
  Linux-aarch64 | Linux-arm64) arch=arm64 ;;
  *) echo 'TruongFlix Server requires Linux on x86_64 or ARM64.' >&2; exit 1 ;;
esac
root=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
export PATH="$root/bin/$arch/trailers:$PATH"
export DENO_NO_UPDATE_CHECK=1
export TF_DIST="${TF_DIST:-$root/dist}"
exec "$root/bin/$arch/truongflix-server" "$@"
