# TruongFlix standalone video server

Run a video library on a Linux server or NAS without a desktop session. The browser and [TV apps](https://github.com/iant4093/TruongFlix/blob/main/tv/README.md) share profiles, collections, queues and playback progress through this server’s own SQLite database. For music, online metadata matching, optimized copies and device administration, use the [full desktop app](https://github.com/iant4093/TruongFlix#install).

## Run the release

Extract [TruongFlix-Server.tar.gz](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz) into an empty directory. Install Node.js 22.13 or later and make sure `ffmpeg` and `ffprobe` are on your path. In Bash, change to the extracted directory, replace `/mnt/videos` with your media folder and run the following.

```bash
export TF_MEDIA=/mnt/videos TF_DATA="$HOME/.local/share/truongflix-server"
export TF_HOST=127.0.0.1
read -r -s -p 'Choose a six-digit access code ' TF_CODE
echo
export TF_CODE
node server/server.mjs
```

Open [the local player](http://127.0.0.1:8732) and enter the code. For a TV or another device, set `TF_HOST` to the server’s private network address before starting it. Use that address on the TV, including the port. `TF_PORT` defaults to `8732`.

Use HTTP only on a trusted network. Codes, PINs and streams travel in clear text over HTTP. For access away from home, use a private VPN or an HTTPS reverse proxy that preserves the Host header.

## Run with Docker

From the repository root, set and export `TF_CODE` as above. Replace the example media path with your own. To connect from another device, replace `127.0.0.1` in the port mapping with the host’s private network address.

```bash
docker build -t truongflix -f server/Dockerfile .
docker run --rm -p 127.0.0.1:8732:8732 -e TF_CODE \
  -v /mnt/videos:/media:ro -v truongflix-data:/data truongflix
```

The container runs as the `node` user. Give it read access to the media mount and write access to the data volume.

## Library and profiles

- Keep the data directory outside the media tree. The server scans at startup and every 30 minutes, skipping hidden directories and symlinks. Name episodes like `Show S01E01.mkv`.
- The player tries MP4, M4V and WebM directly. FFmpeg uses temporary space on the data volume when converting to HLS.
- By default the **Home** profile sees every folder. To limit access, set `TF_PROFILES` before starting the server. With Docker, also pass `-e TF_PROFILES`.

```bash
export TF_PROFILES='[{"name":"Family","folders":["Family","Shows"]},{"name":"Owner","pin":"3841"}]'
```

Change the sample PIN. Folder names refer to top-level media directories. An empty `folders` array hides all videos. Omitting `folders` allows the whole library. Keep profiles in the same order because their positions identify saved settings and progress.

To back up or upgrade, stop the server and copy the data directory. Keep your media, data path and profile order when starting the next release.
