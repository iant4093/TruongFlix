# TruongFlix Server

Host your movies, series and music on macOS, Windows, Linux or a compatible NAS. One running server keeps your library, profiles, watch history, playlists and queues available to the [desktop app](https://github.com/iant4093/TruongFlix#install), browsers and [TV apps](https://github.com/iant4093/TruongFlix/blob/main/tv/README.md). You can also watch together from different devices.

## Start the server

Choose [macOS](#macos-on-apple-silicon), [Windows](#windows-x64), [Linux or NAS](#linux-or-nas) or [Docker](#docker). They use the same Rust server and web player. You can run them without installing Node.js or the desktop app.

If you’re moving your library from the desktop app, [import a backup](#move-from-the-desktop-app) before starting the server for the first time. If you already run a standalone server, [back it up before upgrading](#back-up-or-upgrade).

### macOS on Apple silicon

Download the [Mac server ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server-macOS-arm64.zip) for macOS 15 or later. Extract the entire **TruongFlix Server** folder. It includes FFmpeg, FFprobe, yt-dlp and Deno.

1. Open `Start.command`. Paste the full path to your media folder without quotes. Press Enter for access only on this Mac, type `auto` to follow your LAN address, or enter this Mac’s private IPv4 address for other screens.
2. Choose a six-digit access code and a four-digit owner PIN. Open the address printed in Terminal and sign in. Keep Terminal open while hosting. Press Control+C to stop.
3. For automatic startup, stop the foreground server and open `Install Service.command` from your usual Mac account. Approve the administrator prompt to register the [launchd service](https://support.apple.com/guide/terminal/script-management-with-launchd-apdc6c1077b-5d5d-4d35-9c19-60f2397b2369/2.15/mac). It runs as your account when the Mac starts. Only one account can install this service on a Mac.

Both modes use `~/Library/Application Support/TruongFlix Server/`. Keep `settings.json` private. Your library is in `data` by default. To change settings, stop the foreground server or open `Remove Service.command`, edit the file and start or install again. Removing the service keeps your media, settings and library. For shares that mount only after sign-in, use `Start.command` after connecting.

The Mac server uses an ad hoc signature and has no Apple notarization. If macOS blocks a launcher or bundled tool, verify your download against [SHA256SUMS](https://github.com/iant4093/TruongFlix/releases/latest/download/SHA256SUMS) and follow [Apple’s guidance](https://support.apple.com/en-us/102445) only if you trust the download.

### Windows x64

Download the [Windows server ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server-Windows-x64.zip) and extract the entire archive into a new folder. It includes FFmpeg, FFprobe, yt-dlp and Deno. Choose **one** way to run it.

| How you want to run it | What to open | Settings and data folder |
|---|---|---|
| While you’re signed in | Double-click `Start.cmd`. Keep the window open, then press Ctrl+C to stop. | `%LOCALAPPDATA%\TruongFlix Server` |
| Whenever Windows starts | Right-click `Install Service.cmd` and choose **Run as administrator**. Manage **TruongFlix Server** in Windows Services. | `%ProgramData%\TruongFlix Server` |

On first launch, enter the full path to your media folder. At the network prompt, press Enter for access only on this computer, type `auto` to follow your LAN address, or enter this computer’s private IPv4 address for other screens. Choose a six-digit server code and a four-digit owner PIN. At the backup prompt, press Enter for a fresh library or paste the path to a [desktop export](#move-from-the-desktop-app). Open the web address shown in the window and sign in with the server code.

Each mode keeps its own `settings.json` and `data` folder. Keep the settings file private. It contains the access code, PIN and any service credentials you add. To change a setting, stop the server, edit the corresponding `TF_` value in the JSON file and start it again. Keep codes and PINs in quotes. For multiple profiles, use a JSON array for `TF_PROFILES`.

The service runs as LocalService. Give `NT SERVICE\TruongFlixServer` read access to the media and archive folders if needed. The installer leaves their permissions unchanged. For a network share that requires your user credentials, use `Start.cmd` while signed in. If Windows Firewall blocks connections, allow TCP on the server port and UDP on the discovery port only on your trusted private network.

To remove the service, right-click `Remove Service.cmd` and choose **Run as administrator**. This keeps your settings, library data and media. For scripted launches, `runtime\truongflix-server.exe` also accepts the same environment variables as Linux, or an explicit `--config "C:\path\to\settings.json"`.

### Linux or NAS

[TruongFlix-Server.tar.gz](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz) contains native Linux builds for x86-64 and ARM64, the web player and the trailer tools. Use a system with glibc 2.36 and OpenSSL 3 or compatible versions, such as Debian 12. Install FFmpeg with `ffmpeg` and `ffprobe` on your path. The [Docker image](#docker) includes these dependencies.

For a new installation, extract the archive into an empty directory. Run these commands in Bash from that directory, replacing `/mnt/media` with your media folder. To [import a desktop backup](#move-from-the-desktop-app), stop before the last line.

```bash
export TF_MEDIA=/mnt/media TF_DATA="$HOME/.local/share/truongflix-server"
export TF_HOST=127.0.0.1
read -r -s -p 'Choose a six-digit access code ' TF_CODE
echo
read -r -s -p 'Choose a four-digit owner PIN ' TF_ADMIN_PIN
echo
export TF_CODE TF_ADMIN_PIN
./start.sh
```

Open [the local player](http://127.0.0.1:8732), sign in with the access code and choose **Home**.

### Connect other screens

For access from your home network, set `TF_HOST=auto` before starting it. This keeps loopback available and follows a private IPv4 interface when Wi-Fi reconnects or DHCP changes the address. Existing fixed addresses stay fixed. To switch, change `TF_HOST` in your settings and restart. On computers with several networks, set the exact private IPv4 address to choose one. Set `TF_NAME` to a name you’ll recognize, such as `Living room`. The default `TF_PORT` is `8732`.

- In the desktop or TV app, select the nearby server. If it’s missing, enter its hostname or IP address. Include the port if you changed it. In a browser, open the full address, such as `http://192.168.1.20:8732`.
- Enter your access code or choose **Sign in with your phone**. On an already signed-in owner profile, open **Link a device**, check that the screen and code match, then approve within two minutes. Profile PINs still apply.
- Discovery uses UDP port `8733` on the same private IPv4 subnet. Set `TF_DISCOVERY=false` to disable replies. Manual connections still work.
- With discovery enabled, the server also announces a stable `truongflix-….local` name over mDNS on supported IPv4 LANs. Use the **Local network name** printed at startup, including the port. Loopback-only servers stay private. If multicast is blocked or the server runs inside a container with a separate network, use the host’s LAN address. A DHCP reservation keeps a specific `TF_HOST` address assigned to that computer.

Use HTTP only on a trusted network. Codes, PINs and streams travel in clear text over HTTP. For access away from home, use a private VPN or an HTTPS reverse proxy that preserves the Host header.

For [home screen installation and offline reopening](../README.md#add-truongflix-to-your-phone), use a consistent HTTPS address with a certificate trusted by the phone. A private HTTPS reverse proxy can run entirely on your LAN. Forward the root path, including the manifest, icons, service worker and API. Local HTTP still works in an open browser tab.

### Docker

From the repository root, export `TF_CODE` and `TF_ADMIN_PIN` as above. Substitute your media folder. To connect from other devices, replace `127.0.0.1` in the port mapping with your host’s private network address.

```bash
docker build -t truongflix -f server/Dockerfile .
docker run --rm -p 127.0.0.1:8732:8732 -e TF_CODE -e TF_ADMIN_PIN \
  -v /mnt/media:/media:ro -v truongflix-data:/data truongflix
```

The container runs as `truongflix` (UID and GID `1000`). Give it read access to the media mount and write access to the data volume. Pass additional settings with `-e NAME` after exporting them on the host. Docker bridge networks can block discovery broadcasts. If your server doesn’t appear, enter the host’s address and published port once and select it from saved servers next time.

## Move from the desktop app

**Staying on desktop?** Use the app’s normal update. This optional transfer is for moving to a new standalone library. It reads a portable export once. The two libraries then run independently.

1. In the desktop app, open **Settings → About → Backup & restore → Export**. Leave **Include passwords and keys** off. Keep the `.truongflix-backup` private.
2. Make your media available under one `TF_MEDIA` folder. The export contains no videos or music. Keep the original folder names and paths within each folder. For example, put `D:\Films\Arrival.mkv` at `/mnt/media/Films/Arrival.mkv`. Restricted profiles need a distinct matching top-level folder for each allowed desktop folder.
3. Use a **new, empty** `TF_DATA` folder outside your media and one unrestricted owner. Choose the method below. Review the matched and skipped counts before confirming. If files are missing, check the paths and preview again.
4. Start the server, sign in and check your profiles, Continue Watching, My List and playlists before retiring the original library.

| Platform | Import before first startup |
|---|---|
| macOS | Open `Import Desktop Backup.command`. Complete setup, paste the backup path and confirm the preview. Then open `Start.command` or `Install Service.command`. |
| Windows | Open `Start.cmd` or run `Install Service.cmd` as administrator. Enter the backup path when prompted. Confirm to import and start. Declining stops setup and keeps the saved settings for another attempt. |
| Linux | Export the variables in [Linux or NAS](#linux-or-nas). Run the preview below, then repeat without `--dry-run` to import. |
| Docker | Mount the backup read-only alongside the same media and empty data volume. Run the preview below, then repeat without `--dry-run`. |

```bash
# Linux
./start.sh --import-desktop "/path/to/Library.truongflix-backup" --dry-run

# Docker
docker run --rm -e TF_CODE -e TF_ADMIN_PIN \
  -v /mnt/media:/media:ro -v truongflix-data:/data \
  -v "/path/to/Library.truongflix-backup:/backup:ro" \
  truongflix ./truongflix-server --import-desktop /backup --dry-run
```

For scripted imports, the executable in `runtime` on macOS and Windows accepts `--config "path/to/settings.json" --import-desktop "path/to/Library.truongflix-backup" --dry-run`. Preview never writes to the target library. A real import refuses an occupied data folder or a backup with no matches.

The importer accepts desktop exports in formats 1 and 2. It transfers profiles, PINs, watch history, progress, My List, collections, queues, playlists, favourite songs and play history where the server can match them. A new owner PIN from setup takes precedence. Ambiguous files and size mismatches are skipped. If a folder rule cannot be preserved, the import stops. Set up online service keys and reconnect devices separately. The desktop app retains its own settings, downloaded subtitles and optimized copies.

## Organize your library

The server scans at startup and every 30 minutes. It skips hidden entries and symbolic links. Local files work without a catalog key. For example, the scanner understands this layout.

```text
Movies/Arrival (2016)/Arrival (2016).mkv
Movies/Arrival (2016)/Arrival (2016).en.srt
Movies/Arrival (2016)/movie.nfo
Movies/Arrival (2016)/poster.jpg
Shows/Orbit/tvshow.nfo
Shows/Orbit/fanart.jpg
Shows/Orbit/Season 01/Orbit S01E01.mkv
Shows/Orbit/Season 01/Orbit S01E01-thumb.jpg
Music/Artist/Album/01 Song.flac
Music/Artist/Album/01 Song.lrc
Music/Artist/Album/cover.jpg
```

Compatible files play directly. When the player supports the H.264 picture but needs a different container or audio format, the server can repackage the original video and convert only the audio. The server uses FFmpeg for conversions, additional audio tracks, rendered subtitles and timeline previews. For a native Linux installation, choose an FFmpeg build with libass for text subtitles and zscale and tonemap for HDR conversion. The Mac and Windows ZIPs and Docker image include these filters. Opening credits are detected in the background. Set `TF_DETECT_INTROS=false` to use chapter markers alone.

**Server activity** shows the installed version, whether analysis is running and how many media paths are unavailable. Runtime totals refresh when analysis finishes.

If a drive disconnects, you can keep watching from the other folders. Automatic downloads pause when a scan cannot verify previously indexed videos. On macOS and Linux this includes separate volumes mounted inside the media folder. Reconnect the drive at its original path and choose **Scan library**. A connected web player retries pending progress from saved copies.

The server reserves 512 MiB of free space by default when copying or optimizing videos and converting streams or offline downloads. Direct playback and unconverted downloads remain available when conversion space is low. Set `TF_RESERVE_BYTES` to a nonnegative whole number of bytes to change the reserve. It checks for unused optimized copies at startup and hourly. Only unchanged copies registered by the server and unused for 30 days qualify for removal. Originals and older unregistered copies are kept.

## Manage viewers

Choose the owner profile and open **Server activity** to see active streams, stop one or request a library scan. With an owner PIN, open the profile picker and choose **Manage Profiles**. Under **Signed-in devices** you can sign out a device or rescan the library. Without a PIN, the default Home profile is open to everyone with the access code.

In **Manage Profiles → Server settings**, you can change the name, discovery, automatic scanning, intro detection and skipping, the still-watching prompt, and how the server handles downloads, requests and upcoming episodes. Select **Save changes**. If another screen has changed these settings, reload before editing again.

Explicit values for `TF_NAME`, `TF_DISCOVERY`, `TF_DETECT_INTROS` and `TF_APPROVALS` lock the corresponding controls. Remove the override and restart the server to make that setting editable. Configure media paths, network binding, access codes and service credentials on the host.

For folder restrictions or multiple initial profiles, set `TF_PROFILES` instead of `TF_ADMIN_PIN`. Change the sample PIN before using it.

```bash
export TF_PROFILES='[{"name":"Family","folders":["Family","Shows"],"download_mask":0},{"name":"Owner","role":"admin","pin":"3841"}]'
```

Folder names are relative to the media root. Omitting `folders` allows the whole library. An empty array hides all folders. Keep configured profiles in the same order across restarts because their positions identify saved settings and progress.

## Optional services

| What you want | What to set |
|---|---|
| Online matches, cast, recommendations and discovery | `TF_TMDB_KEY` for [TMDB](https://developer.themoviedb.org/docs/getting-started) |
| Additional ratings | `TF_OMDB_KEY` for [OMDb](https://www.omdbapi.com/) |
| Subtitle search | `TF_OPENSUBTITLES_KEY` and, for account downloads, `TF_OPENSUBTITLES_USER` and `TF_OPENSUBTITLES_PASSWORD` |
| Catalog trailers | All packages include `yt-dlp` and Deno. Local MP4 trailers work offline. |
| Server downloads and following releases | `TF_SOURCE` points to your own archive. Set `TF_APPROVALS=true` for owner review of eligible requests. |

For current shows, the server checks [TVmaze](https://www.tvmaze.com/) for streaming dates that come before TMDB’s broadcast dates. If a date looks late or is missing, select an individual episode to stream or download it. Your profile needs permission and the file must be available in the archive. Automatic downloads and season packs still follow the release schedule.

### Import from an archive

Use a separate read-only mount or an HTTP(S) base URL for `TF_SOURCE`. Remote archives must support HEAD and GET with file sizes. Set `TF_SOURCE_TOKEN` for a bearer token over HTTPS. Only expose files you’re authorized to share.

| Content | Relative path in the archive |
|---|---|
| Movie | `movie/<TMDB ID>/1080p.mp4` |
| Episode | `tv/<TMDB ID>/<season>/<episode>/4K.mkv` |
| Music | `music/<iTunes album ID>/<track ID>.flac` |

Video files use the names `1080p` or `4K` with an MP4, MKV or WebM extension. Music accepts FLAC, MP3, M4A and Opus. Give folder-restricted viewers access to `Downloads` if they should see imported files. For adult viewers the download permissions are additive, with `1` for movies, `2` for TV and `4` for music. Set `download_mask` to `0` to disable all three.

The server verifies each copy before playback. Temporary streams expire after about 48 hours of inactivity unless kept. The desktop app handles desktop-specific sources, torrents and playback on the host computer.

## Scheduled server backups

Create a private folder outside your media library. Set `TF_BACKUP_DIR` to its absolute path in your environment or settings file, then restart the server. In Docker, mount that folder as a writable volume and use the container path. Backups run daily by default. Set `TF_BACKUP_HOURS` to an interval in hours (1–8760), or 0 to disable them. The server checks at startup and every 15 minutes, retries missed backups and keeps seven complete scheduled copies plus the latest incomplete one. If a folder is unavailable, the log reports it.

For the Windows service, give `NT SERVICE\TruongFlixServer` **Modify** access to the backup folder. The installer leaves its permissions unchanged. If another program locks an old backup, close it so the server can finish rotating copies on the next check. Changed files are preserved and no longer count toward the seven.

If the backup record is damaged, stop the server, move `TF_DATA/scheduled-backups.json` aside and restart. Existing backups stay untouched. Rotation starts again with new copies.

A `.truongflix-server` file contains the server database, profiles, history, downloaded subtitles and playlist art. Keep it private. It excludes device sign-ins, your launch configuration, media, downloaded videos and optimized copies. Save those separately. Keep the same server configuration for restores and sign in again afterward.

Stop the server before a manual backup or restore. On Linux, use the following commands. On Mac or Windows use the server executable inside `runtime` with `--config "path/to/settings.json"` before the options. In Docker use the same data volume, configuration and backup mount.

```sh
./start.sh --backup-server /backups/Home.truongflix-server
./start.sh --restore-server /backups/Home.truongflix-server --dry-run
./start.sh --restore-server /backups/Home.truongflix-server
```

Preview checks the backup without writing to the destination. Restore first saves the existing library in `TF_DATA/recovery`. Use the same restore command with that file to undo a restore. Manual and recovery copies stay until you remove them. If a subtitle or cover conflicts, or only SQLite journal files remain, restore into a new data folder to preserve the existing files.

## Back up or upgrade

These steps apply to the standalone server and Docker. If you hosted your library with the desktop app, use its normal update instead.

Keep `TF_DATA` outside the media tree. It holds the SQLite database, edits, downloaded subtitles, imported files, optimized copies and temporary conversion files. Only one server can use a data folder at a time. Check the installed version with `./start.sh --version` on Linux, `./runtime/truongflix-server --version` on Mac or `.\runtime\truongflix-server.exe --version` on Windows. Source builds without a release version show `-dev`.

1. Stop the server and back up the entire `TF_DATA` directory or Docker data volume. Keep your environment settings or a private backup of `settings.json`.
2. Extract the new release into a separate directory.
   - **macOS** — Use the new `Start.command` or open the new `Install Service.command` to replace the installed copy. Both reuse the same settings and data.
   - **Windows** — Use the same launch mode as before. Open the new `Start.cmd` or run the new `Install Service.cmd` as administrator to update the service in place. Both reuse their existing settings and data.
   - **Linux** — Run the new `start.sh`. If you’re upgrading from v3, replace `node server/server.mjs` with `./start.sh` in your startup command.
   - **Docker** — Rebuild the image and reuse the existing mounts.
3. Start one server with the same library, access code and profile order. When changing operating systems, copy the stopped data folder in full, preserve relative media paths and update `TF_MEDIA`, `TF_DATA` and any archive paths for the new machine. Check Continue Watching, collections, subtitles and skip markers before removing the old installation.

The Mac and Windows service installers keep the previous runtime until the new server starts. If the installer finds changed files or a runtime from an older release without a file inventory, it keeps that folder for review and prints its location.
