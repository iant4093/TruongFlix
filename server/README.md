# TruongFlix Server

Host your movies, series and music on a Linux computer or NAS. One running server keeps your library, profiles, watch history, playlists and queues available to the [desktop app](https://github.com/iant4093/TruongFlix#install), browsers and [TV apps](https://github.com/iant4093/TruongFlix/blob/main/tv/README.md). You can also watch together from different devices.

## Start the server

[TruongFlix-Server.tar.gz](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz) contains native Linux builds for x86-64 and ARM64, the web player and the trailer tools. The server runs without Node.js. Use a system with glibc 2.36 and OpenSSL 3 or compatible versions, such as Debian 12. Install FFmpeg with `ffmpeg` and `ffprobe` on your path. The [Docker image](#docker) includes these dependencies.

If you already run a v3 server, [back up your data first](#back-up-or-upgrade). For a new installation, extract the archive into an empty directory. Run these commands in Bash from that directory, replacing `/mnt/media` with your media folder.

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

Compatible files play directly. When the player supports the H.264 picture but needs a different container or audio format, the server can repackage the original video and convert only the audio. The server uses FFmpeg for conversions, additional audio tracks, rendered subtitles and timeline previews. Install a build with libass for text subtitles and zscale and tonemap for HDR conversion. Opening credits are detected in the background. Set `TF_DETECT_INTROS=false` to use chapter markers alone.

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
| Catalog trailers | Both packages include `yt-dlp` and Deno. Local MP4 trailers work offline. |
| Server downloads and following releases | `TF_SOURCE` points to your own archive. Set `TF_APPROVALS=true` for owner review of eligible requests. |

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

1. Stop the server and back up the entire `TF_DATA` directory or Docker data volume. Keep your existing environment settings.
2. Extract the new release into a separate directory. If you’re upgrading from v3, replace `node server/server.mjs` with `start.sh` in your startup command. For a v4 update, use the new copy of `start.sh`. For Docker, rebuild the image and reuse the existing mounts.
3. Start one server with the same `TF_MEDIA`, `TF_DATA`, access code and profile order. Open a profile and check its Continue Watching row and collections before removing the old installation.
