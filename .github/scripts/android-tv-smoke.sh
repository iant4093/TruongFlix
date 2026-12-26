#!/usr/bin/env bash
# A disposable Android TV image. The test refuses to run on physical devices.
set -euo pipefail

export ANDROID_SERIAL=emulator-5570
export PATH="$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
export ANDROID_AVD_HOME="$RUNNER_TEMP/tv-avd"
mkdir -p "$ANDROID_AVD_HOME"
test -e /dev/kvm
sudo setfacl -m "u:$(id -un):rw" /dev/kvm
image="system-images;android-34;android-tv;x86"
# The SDK mirror occasionally returns a partial emulator archive. Only retry
# the download and installation, never a failed device or playback check.
for attempt in 1 2 3; do
  if sdkmanager "$image" emulator platform-tools; then break; fi
  if [[ "$attempt" == 3 ]]; then exit 1; fi
  sleep "$((attempt * 5))"
done
echo no | avdmanager create avd --name truongflix --package "$image" --device tv_720p
# The emulator imports the host public key on first boot. Initialize adb
# before starting it so a clean runner never races that import.
adb start-server
test -s "$HOME/.android/adbkey.pub"
# The tv_720p hardware profile otherwise runs out of RAM when WebView
# and the system input service start together on API 34.
# Play services can update its font provider on first boot, killing every
# open WebView. Only the host fixture at 10.0.2.2 needs to be reachable.
# Use a reserved test address for DNS to keep this image reproducible.
emulator -dns-server 192.0.2.1 -avd truongflix -port 5570 -memory 2048 -cores 2 -no-window -no-snapshot -no-audio -no-boot-anim -no-metrics \
  -gpu swiftshader_indirect -camera-back none -camera-front none > "$RUNNER_TEMP/emulator.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for _ in {1..120}; do
  if ! kill -0 "$pid" 2>/dev/null; then tail -60 "$RUNNER_TEMP/emulator.log"; exit 1; fi
  if [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)" == 1 ]]; then break; fi
  sleep 2
done
if [[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" != 1 ]]; then
  adb devices
  tail -40 "$RUNNER_TEMP/emulator.log"
  exit 1
fi
adb shell input keyevent 82
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
# Finish the first post-boot launcher startup before testing foreground input.
adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.HOME
sleep 5
if ! node --test tv/tests/android.test.mjs; then
  adb shell 'head -5 /proc/meminfo' || true
  adb shell dumpsys window | grep mCurrentFocus || true
  adb logcat -b events -d | grep -E 'am_kill|am_proc_died|wm_resume_activity' | tail -20 || true
  adb logcat -b crash -d | tail -24 || true
  exit 1
fi
