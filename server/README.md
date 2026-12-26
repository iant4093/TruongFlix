# TruongFlix Server

Host your movies, series and music on Windows, Linux or a compatible NAS. One running server keeps your library, profiles, watch history, playlists and queues available to the [desktop app](https://github.com/iant4093/TruongFlix#install), browsers and [TV apps](https://github.com/iant4093/TruongFlix/blob/main/tv/README.md). You can also watch together from different devices.

## Start the server

Choose [Windows x64](#windows-x64), [Linux or NAS](#linux-or-nas) or [Docker](#docker). All three use the same server and web player. You can run them without installing Node.js or the desktop app. For an existing installation, [back up your server first](#back-up-or-upgrade).

### Windows x64

Download the [Windows server ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server-Windows-x64.zip) and extract the entire archive into a new folder. It includes FFmpeg, FFprobe, yt-dlp and Deno. Choose **one** way to run it.

| How you want to run it | What to open | Settings and data folder |
|---|---|---|
| While you’re signed in | Double-click `Start.cmd`. Keep the window open, then press Ctrl+C to stop. | `%LOCALAPPDATA%\TruongFlix Server` |
| Whenever Windows starts | Right-click `Install Service.cmd` and choose **Run as administrator**. Manage **TruongFlix Server** in Windows Services. | `%ProgramData%\TruongFlix Server` |

On first launch, enter the full path to your media folder. At the network prompt, press Enter to use this computer only or enter this computer’s private IPv4 address for other screens. Choose a six-digit server code and a four-digit owner PIN. Open the web address shown in the window. Sign in with the server code and choose **Home**.

Each mode keeps its own `settings.json` and `data` folder. Keep the settings file private. It contains the access code, PIN and any service credentials you add. To change a setting, stop the server, edit the corresponding `TF_` value in the JSON file and start it again. Keep codes and PINs in quotes. For multiple profiles, use a JSON array for `TF_PROFILES`.

The service runs as LocalService. Give `NT SERVICE\TruongFlixServer` read access to the media and archive folders if needed. The installer leaves their permissions unchanged. For a network share that requires your user credentials, use `Start.cmd` while signed in. If Windows Firewall blocks connections, allow TCP on the server port and UDP on the discovery port only on your trusted private network.

To remove the service, right-click `Remove Service.cmd` and choose **Run as administrator**. This keeps your settings, library data and media. For scripted launches, `runtime\truongflix-server.exe` also accepts the same environment variables as Linux, or an explicit `--config "C:\path\to\settings.json"`.

### Linux or NAS

[TruongFlix-Server.tar.gz](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz) contains native Linux builds for x86-64 and ARM64, the web player and the trailer tools. Use a system with glibc 2.36 and OpenSSL 3 or compatible versions, such as Debian 12. Install FFmpeg with `ffmpeg` and `ffprobe` on your path. The [Docker image](#docker) includes these dependencies.

For a new installation, extract the archive into an empty directory. Run these commands in Bash from that directory, replacing `/mnt/media` with your media folder.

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

For access from your home network, set `TF_HOST` to the server’s private network address before starting it. Set `TF_NAME` to a name you’ll recognize, such as `Living room`. The default `TF_PORT` is `8732`.

- In the desktop or TV app, select the nearby server. If it’s missing, enter its hostname or IP address. Include the port if you changed it. In a browser, open the full address, such as `http://192.168.1.20:8732`.
- Enter your access code or choose **Sign in with your phone**. On an already signed-in owner profile, open **Link a device**, check that the screen and code match, then approve within two minutes. Profile PINs still apply.
- Discovery uses UDP port `8733` on the same private IPv4 subnet. Set `TF_DISCOVERY=false` to disable replies. Manual connections still work.

Use HTTP only on a trusted network. Codes, PINs and streams travel in clear text over HTTP. For access away from home, use a private VPN or an HTTPS reverse proxy that preserves the Host header.

### Docker

From the repository root, export `TF_CODE` and `TF_ADMIN_PIN` as above. Substitute your media folder. To connect from other devices, replace `127.0.0.1` in the port mapping with your host’s private network address.

```bash
docker build -t truongflix -f server/Dockerfile .
docker run --rm -p 127.0.0.1:8732:8732 -e TF_CODE -e TF_ADMIN_PIN \
  -v /mnt/media:/media:ro -v truongflix-data:/data truongflix
```

The container runs as `truongflix` (UID and GID `1000`). Give it read access to the media mount and write access to the data volume. Pass additional settings with `-e NAME` after exporting them on the host. Docker bridge networks can block discovery broadcasts. If your server doesn’t appear, enter the host’s address and published port once and select it from saved servers next time.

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

Compatible files play directly. When the player supports the H.264 picture but needs a different container or audio format, the server can repackage the original video and convert only the audio. The server uses FFmpeg for conversions, additional audio tracks, rendered subtitles and timeline previews. For a native Linux installation, choose an FFmpeg build with libass for text subtitles and zscale and tonemap for HDR conversion. The Windows ZIP and Docker image include these filters. Opening credits are detected in the background. Set `TF_DETECT_INTROS=false` to use chapter markers alone.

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

## Back up or upgrade

These steps apply to the standalone server and Docker. If you hosted your library with the desktop app, use its normal update instead.

Keep `TF_DATA` outside the media tree. It holds the SQLite database, edits, downloaded subtitles, imported files, optimized copies and temporary conversion files.

1. Stop the server and back up the entire `TF_DATA` directory or Docker data volume. Keep your environment settings or a private backup of `settings.json`.
2. Extract the new release into a separate directory.
   - **Windows** — Use the same launch mode as before. Open the new `Start.cmd` or run the new `Install Service.cmd` as administrator to update the service in place. Both reuse their existing settings and data.
   - **Linux** — Run the new `start.sh`. If you’re upgrading from v3, replace `node server/server.mjs` with `./start.sh` in your startup command.
   - **Docker** — Rebuild the image and reuse the existing mounts.
3. Start one server with the same `TF_MEDIA`, `TF_DATA`, access code and profile order. Open a profile and check its Continue Watching row and collections before removing the old installation.
