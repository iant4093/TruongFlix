#!/bin/bash
# Foreground and launchd use the same per-user library. Only registering
# the system job requires administrator permission. The job runs as this user.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
action=${1:-}
base=$(cd -P "$(dirname "$0")" && pwd)
state="$HOME/Library/Application Support/TruongFlix Server"
settings="$state/settings.json"
service="$state/Service"
label=com.iantruong.truongflix.server
plist="/Library/LaunchDaemons/$label.plist"
job="system/$label"
account=$(id -un)

fail() { echo "$*" >&2; exit 1; }
[[ $EUID != 0 ]] || fail "Open this command as your normal Mac account."
[[ "$HOME" = /* ]] || fail "Cannot find your home directory."

read_digits() {
  while true; do
    read -rs -p "$1 " secret
    echo
    if [[ "$secret" =~ ^[0-9]+$ && ${#secret} -eq $2 ]]; then return; fi
    echo "Use exactly $2 digits."
  done
}

initialize() {
  local file=$1 media address secret
  if [[ -e "$settings" ]]; then
    [[ -z "$file" ]] || fail "Settings already exist at $settings"
    return
  fi
  if [[ -n "$file" ]]; then
    plutil -convert json -o "$scratch/settings" "$file"
  else
    echo "First launch. Settings will be saved in $settings"
    while true; do
      read -r -p "Full path to the media folder (paste the path without quotes) " media
      if [[ "$media" = /* && -d "$media" ]]; then break; fi
      echo "Choose an accessible folder on this Mac."
    done
    while true; do
      read -r -p "Type auto for the home network, a fixed private IPv4 address, or Enter for this Mac only " address
      address=${address:-127.0.0.1}
      if [[ "$address" = 127.0.0.1 || "$address" = auto ]]; then break; fi
      if [[ "$address" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]] &&
         awk -F. 'NF!=4 {exit 1} {for(i=1;i<=4;i++) if ($i !~ /^(0|[1-9][0-9]?[0-9]?)$/ || $i>255) exit 1}' <<< "$address"; then break; fi
      echo "Enter a private IPv4 address assigned to this Mac."
    done
    read_digits "Choose a six-digit server code" 6
    local code=$secret
    read_digits "Choose a four-digit owner PIN" 4
    # Bash builtin, so codes are never passed on the process command line.
    printf '{"TF_CODE":"%s","TF_ADMIN_PIN":"%s","TF_PORT":8732}' "$code" "$secret" > "$scratch/settings"
    plutil -insert TF_MEDIA -string "$media" "$scratch/settings"
    plutil -insert TF_HOST -string "$address" "$scratch/settings"
  fi
  media=$(plutil -extract TF_MEDIA raw -expect string "$scratch/settings")
  [[ "$media" = /* && -d "$media" ]] || fail "Check the media folder in TF_MEDIA."
  secret=$(plutil -extract TF_CODE raw -expect string "$scratch/settings")
  [[ "$secret" =~ ^[0-9]{6}$ ]] || fail "Choose a six-digit server code."
  if ! plutil -extract TF_DATA raw "$scratch/settings" >/dev/null 2>&1; then
    plutil -insert TF_DATA -string "$state/data" "$scratch/settings"
  fi
  plutil -convert json -r -o "$scratch/new.json" "$scratch/settings"
  chmod 600 "$scratch/new.json"
  ln "$scratch/new.json" "$settings" || fail "Could not save the new settings."
}

make_job() {
  local file=$1
  plutil -create xml1 "$file"
  plutil -insert Label -string "$label" "$file"
  plutil -insert UserName -string "$account" "$file"
  plutil -insert WorkingDirectory -string "$state" "$file"
  plutil -insert EnvironmentVariables -dictionary "$file"
  plutil -insert EnvironmentVariables.HOME -string "$HOME" "$file"
  plutil -insert ProgramArguments -array "$file"
  plutil -insert ProgramArguments.0 -string "$service/truongflix-server" "$file"
  plutil -insert ProgramArguments.1 -string --service "$file"
  plutil -insert ProgramArguments.2 -string --config "$file"
  plutil -insert ProgramArguments.3 -string "$settings" "$file"
  plutil -insert RunAtLoad -bool YES "$file"
  plutil -insert KeepAlive -dictionary "$file"
  plutil -insert KeepAlive.SuccessfulExit -bool NO "$file"
  plutil -insert ThrottleInterval -integer 30 "$file"
  plutil -insert ExitTimeOut -integer 30 "$file"
  plutil -insert Umask -integer 63 "$file"
  plutil -lint "$file"
}

registered() { launchctl print "$job" >/dev/null 2>&1; }

stop_job() {
  if registered; then
    local pid i
    pid=$(launchctl print "$job" | awk '/^[[:space:]]*pid = / {print $3; exit}') || return 1
    sudo /bin/launchctl bootout "$job" || return 1
    for ((i=0; i<60; i++)); do
      if ! registered && { [[ ! "$pid" =~ ^[0-9]+$ ]] || ! kill -0 "$pid" 2>/dev/null; }; then
        return 0
      fi
      sleep 1
    done
    return 1
  fi
}

start_job() {
  sudo /bin/launchctl bootstrap system "$plist" || return 1
  echo "Waiting for the library scan to finish…"
  local status pid i
  for ((i=0; i<1200; i++)); do
    status=$(launchctl print "$job") || return 1
    pid=$(awk '/^[[:space:]]*pid = / {print $3; exit}' <<< "$status")
    if [[ -n "$pid" && -f "$state/.truongflix-service.pid" && "$(cat "$state/.truongflix-service.pid")" = "$pid" ]]; then
      return 0
    fi
    if [[ -z "$pid" && ( "$status" =~ last\ exit\ code\ =\ [0-9]+ || "$status" = *"last terminating signal ="* ) ]]; then
      return 1
    fi
    sleep 1
  done
  return 1
}

# A marker alone cannot tell us whether someone added files to Service.
# Inventory only the runtime we installed, never the library or settings.
runtime_contents() (
  cd "$1" || exit 1
  find . ! -type f -print | LC_ALL=C sort || exit 1
  find . -type f ! -path './.truongflix-runtime' -print0 |
    xargs -0 shasum -a 256 | LC_ALL=C sort
)

install_job() { sudo /usr/bin/install -o root -g wheel -m 644 "$1" "$plist"; }

rollback() {
  echo "Startup failed. Restoring the previous installation…" >&2
  stop_job || return 1
  if [[ ! -d "$scratch/new" && -d "$service" ]]; then mv "$service" "$scratch/failed" || return 1; fi
  if [[ -d "$scratch/previous" ]]; then mv "$scratch/previous" "$service" || return 1; fi
  if [[ -f "$scratch/previous.plist" ]]; then
    install_job "$scratch/previous.plist" && start_job
  else
    sudo /bin/rm -f "$plist"
  fi
}

finish() {
  trap - EXIT
  trap '' INT TERM HUP
  if [[ "$upgrading" = yes ]] && ! rollback; then
    echo "Could not complete the rollback. Check $state and $scratch before retrying." >&2
    return 1
  fi
  if [[ -d "$scratch/previous" ]] &&
     ! runtime_contents "$scratch/previous" | cmp -s - "$scratch/previous/.truongflix-runtime"; then
    local saved="$state/Service Backup ${scratch##*.}"
    mv "$scratch/previous" "$saved" || return 1
    echo "The previous service folder contained changes. It was kept at $saved"
  fi
  rm -rf "$scratch"
}

case "$action" in
  Start|Import|Install|Remove) ;;
  *) fail "Usage: Server.sh Start|Import|Install|Remove [settings.json]" ;;
esac
mkdir -p "$state"
scratch=$(mktemp -d "$state/.setup.XXXXXXXX")
upgrading=no
trap finish EXIT
trap 'exit 1' INT TERM HUP
if [[ "$action" != Remove ]]; then
  initialize "${2:-}"
  echo "Settings saved at $settings"
  data=$(plutil -extract TF_DATA raw -expect string "$settings")
  [[ "$data" = /* && "$data/" != "$service/"* ]] || fail "Choose a separate absolute TF_DATA folder."
fi
if [[ "$action" = Start ]]; then
  echo "Keep this window open. Press Control+C to stop."
  finish
  trap - INT TERM HUP
  exec "$base/runtime/truongflix-server" --config "$settings"
fi
if [[ "$action" = Import ]]; then
  read -r -p "Full path to the exported desktop backup " backup
  "$base/runtime/truongflix-server" --config "$settings" --import-desktop "$backup" --dry-run
  read -r -p "Import into the new library at $data? [y/N] " choice
  if [[ "$choice" = y || "$choice" = Y ]]; then
    "$base/runtime/truongflix-server" --config "$settings" --import-desktop "$backup"
  fi
  exit
fi

# Refuse to replace another account's service or a folder we did not install.
if [[ -e "$plist" ]]; then
  [[ ! -L "$plist" && "$(plutil -extract UserName raw "$plist")" = "$account" &&
    "$(plutil -extract ProgramArguments.0 raw "$plist")" = "$service/truongflix-server" ]] ||
    fail "Another account manages this TruongFlix service."
  cp "$plist" "$scratch/previous.plist"
elif registered; then
  fail "There is already a service named $label."
fi
if [[ -e "$service" || -L "$service" ]]; then
  [[ ! -L "$service" && -f "$service/.truongflix-runtime" && ! -L "$service/.truongflix-runtime" ]] ||
    fail "There is already a different folder at $service."
fi
if [[ "$action" = Remove ]]; then
  if [[ -e "$plist" ]]; then
    stop_job || fail "Could not stop the service."
    sudo /bin/rm -f "$plist"
  fi
  if [[ -d "$service" ]]; then mv "$service" "$scratch/previous"; fi
  echo "Service removed. Settings, media and library data were kept."
  exit
fi

ditto "$base/runtime" "$scratch/new"
"$scratch/new/truongflix-server" --version
runtime_contents "$scratch/new" > "$scratch/new/.truongflix-runtime"
make_job "$scratch/new.plist"
sudo -v
stop_job || fail "Could not stop the previous service."
upgrading=yes
if [[ -d "$service" ]]; then mv "$service" "$scratch/previous"; fi
if mv "$scratch/new" "$service" && install_job "$scratch/new.plist" && start_job; then
  upgrading=no
  echo "TruongFlix Server is running and will start automatically when this Mac starts."
  exit
fi

fail "Check the media folder and port, then try Start.command."
