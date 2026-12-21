#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
out="${1:-../../dist/TruongFlix.app}"
mkdir -p "$out"
cp Info.plist "$out/"
xcrun --sdk appletvsimulator swiftc -parse-as-library -sdk "$(xcrun --sdk appletvsimulator --show-sdk-path)" -target "$(uname -m)-apple-tvos17.0-simulator" TruongFlix.swift -o "$out/TruongFlix"
codesign --force --sign - "$out"
