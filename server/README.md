# TruongFlix standalone video server

The standalone server runs without a desktop session. It has its own SQLite library, profiles and viewing history. Its browser interface includes shelves, filters, collections, a play queue, Surprise Me and the web player. The desktop host still provides full metadata matching, optimized copies, scheduled tasks, music and device administration.

## Linux and NAS

Extract TruongFlix-Server.tar.gz. Use Node 22.13 or later, with FFmpeg and ffprobe on PATH. Run from the extracted directory.

```sh
export TF_MEDIA=/mnt/videos TF_DATA="$HOME/.local/share/truongflix"
export TF_HOST=127.0.0.1
read -r -s -p 'Six-digit server code: ' TF_CODE
export TF_CODE
node server/server.mjs
```

Open http://127.0.0.1:8732 on that host. Bind TF_HOST to a private network address to reach it from other devices. TF_PORT defaults to 8732. Keep the server on a trusted network. HTTP exposes access codes, PINs and streams to network observers. Use a private VPN or a TLS reverse proxy that preserves the Host header for remote access.

## Docker

From a checkout of the source tree, with TF_CODE set as above, run

```sh
docker build -t truongflix -f server/Dockerfile .
docker run --rm -p 127.0.0.1:8732:8732 -e TF_CODE \
  -v /mnt/videos:/media:ro -v truongflix-data:/data truongflix
```

Replace 127.0.0.1 with your NAS's LAN address to connect from a TV. The image runs as the node user. Give that user read access to media and write access to the data volume. Keep data outside the media tree. Scans run at startup and every 30 minutes. The scanner skips symlinks and hidden directories. Name episodes like `Show S01E01.mkv`. The player tries MP4, M4V or WebM directly and uses FFmpeg HLS for conversion. Conversions temporarily consume space on the data volume.

## Profiles

By default one Home profile sees all folders. Set TF_PROFILES to a JSON array before starting the server. For Docker also pass `-e TF_PROFILES`.

```sh
export TF_PROFILES='[{"name":"Family","folders":["Family","Shows"]},{"name":"Owner","pin":"3841"}]'
```

Change the sample PIN. Folder names refer to top-level media directories. An empty array blocks all videos and omitting folders grants full access. Profile positions identify saved settings and progress, so preserve the order. Stop the server before copying server.sqlite for backup.
