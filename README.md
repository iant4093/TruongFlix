<div align="center">

<img src="docs/app-icon.png" width="96" alt="TruongFlix app icon">

# TruongFlix

A personal media server and player for your movies, shows and music.

<p>
  <strong>Full desktop app</strong> · Player and built-in server<br>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-macOS.dmg"><img src="docs/downloads/macos.svg" alt="Download for macOS on Apple silicon"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Windows-Setup.exe"><img src="docs/downloads/windows.svg" alt="Download for Windows x64"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Windows-Portable-x64.zip"><img src="docs/downloads/windows-portable.svg" alt="Download the portable Windows x64 ZIP"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-x64.AppImage"><img src="docs/downloads/linux-x64.svg" alt="Download the Linux x64 AppImage"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-arm64.AppImage"><img src="docs/downloads/linux-arm64.svg" alt="Download the Linux ARM64 AppImage"></a>
</p>
<p>
  <strong>Server only</strong> · Includes the web player<br>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server-macOS-arm64.zip"><img src="docs/downloads/macos-server.svg" alt="Download the standalone macOS server ZIP for Apple silicon"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server-Windows-x64.zip"><img src="docs/downloads/windows-server.svg" alt="Download the standalone Windows x64 server ZIP"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz"><img src="docs/downloads/server.svg" alt="Download the Linux and NAS server archive for x64 and ARM64"></a>
</p>
<p>
  <strong>TV apps</strong> · Connect to a running server<br>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/android-tv.svg" alt="Download the Android TV APK"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/google-tv.svg" alt="Download the Google TV APK"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/fire-os.svg" alt="Download the Fire TV APK for Fire OS"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Vega.vpkg"><img src="docs/downloads/vega-os.svg" alt="Download the Fire TV package for Vega OS"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Roku.zip"><img src="docs/downloads/roku.svg" alt="Download the Roku channel ZIP"></a>
</p>

<p><strong>Web player</strong> · Open your server address in a browser. No download needed.</p>

[![CI](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/iant4093/TruongFlix?label=latest&color=555555)](https://github.com/iant4093/TruongFlix/releases/latest)

</div>

Point TruongFlix at your media folders. It groups episodes by season, finds posters and cast, and builds a music library from your tags. Host from the desktop app or a [standalone server](server/README.md), then watch in the app, a browser or on a [TV](tv/README.md) and pick up where you left off.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/1-home.webp" alt="Sprite Fright above six movies with their remaining watch times"><p align="center"><sub><b>Continue Watching</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/2-movies.webp" alt="A library of fourteen animated and live-action films in poster view, sorted by release year"><p align="center"><sub><b>Movies by release year</b></sub></p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/3-episodes.webp" alt="The Caminandes episode guide with a resume point in the second episode"><p align="center"><sub><b>Resume an episode</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/4-music.webp" alt="Kimiko Ishizaka’s Open Goldberg Variations playing with the rest of the album queued"><p align="center"><sub><b>Music and the play queue</b></sub></p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/5-watch-together.webp" alt="Two profiles watching Wing It! together with Queue and Settings beside the playback controls"><p align="center"><sub><b>Watch Together</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/6-roku.webp" alt="Roku Home with Play, More Info and My List for Agent 327 and focus on Sprite Fright in Continue Watching"><p align="center"><sub><b>Your library on Roku</b></sub></p></td>
  </tr>
</table>

<sub>Captured in the web player and Roku SceneGraph simulator. [Blender Open Movies](https://studio.blender.org/films/) artwork and frames © Blender Foundation | [studio.blender.org](https://studio.blender.org/remixing/). [Wing It! frame](https://studio.blender.org/projects/wing-it/3c402f7c9ab362/?asset=7037) by Blender Studio, shown in the player under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Llama Drama](https://commons.wikimedia.org/wiki/File:Caminandes-_Llama_Drama_-_Short_Movie.ogv) by Pablo Vazquez, Beorn Leonard and Francesco Siddi, sound by Jan Morgenstern · [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). [The Open Goldberg Variations](https://freemusicarchive.org/music/Kimiko_Ishizaka/The_Open_Goldberg_Variations/) performed by Kimiko Ishizaka.</sub>

## Features

- **Browse:** genres, actors, release years, My List, collections and **Surprise me**.
- **Keep watching:** progress follows each profile between screens, and you can move playback from one to another.
- **Profiles:** separate history and recommendations, PINs, and a choice of folders for each viewer.
- **Streaming:** compatible files play directly; others keep the original H.264 picture where possible or convert with FFmpeg.
- **Player:** scene previews, audio tracks, subtitle search, skip intro, chapters, speed and a sleep timer.
- **Watch Together:** share a code and play, pause and seek in step.
- **Music:** albums, artists, playlists, a queue you can rearrange and synced lyrics.
- **New releases:** follow upcoming titles and, if the host allows downloads, request movies or add new episodes as they arrive.

## Install

- **macOS** (Apple Silicon, macOS 15+): open the DMG and drag TruongFlix to Applications. The first time, open it from **System Settings › Privacy & Security › Open Anyway** (builds are ad-hoc signed, not notarized).
- **Windows** (x64, Windows 10 or 11): run the setup EXE. If SmartScreen appears, choose **More info › Run anyway**.
- **Linux** (x64 or ARM64): allow the AppImage to run as a program and open it. Debian 13 and Ubuntu 24.04 can use the [x64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-x64.deb) or [ARM64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-arm64.deb).
- **Server only:** follow the steps for [macOS](server/README.md#macos-on-apple-silicon), [Windows](server/README.md#windows-x64), [Linux or NAS](server/README.md#linux-or-nas) or [Docker](server/README.md#docker). You can [bring your desktop library along](server/README.md#move-from-the-desktop-app).
- **TV:** Android TV, Google TV and Fire OS use the APK, Vega OS the VPKG and Roku the ZIP. See the [TV guide](tv/README.md).

Check any download against [SHA256SUMS](https://github.com/iant4093/TruongFlix/releases/latest/download/SHA256SUMS). Turn on **Settings › About › Install updates automatically** for desktop updates.

### Portable desktop

- **Windows:** extract the whole ZIP to a writable folder and keep `TruongFlix.portable` next to `TruongFlix.exe`. It needs the WebView2 Runtime.
- **Linux:** make an empty folder beside the AppImage with the same name plus `.home`, such as `TruongFlix-Linux-x64.AppImage.home`.

The library, profiles and settings travel with it. Passwords and API keys stay in each computer's credential store. To update, quit and replace the program files, keeping your data.

### Connect another screen

1. On the host, turn on **Settings › Devices › Browser access** to see the address and access code. A standalone server uses the code you set.
2. In the desktop or TV app, pick the nearby server or enter its address (port `8732` by default). In a browser, open the address or scan its QR code.
3. Enter the access code, or choose **Sign in with your phone** on a TV, then pick a profile.

With the owner PIN, **Manage Profiles › Server settings** changes the server from any connected screen.

### Add TruongFlix to your phone

Open the address on your phone. On iPhone, choose **Share › Add to Home Screen** in Safari. On Android, choose **Add to Home screen › Install** in Chrome. Sign in from the new icon before saving anything offline, and keep using the same address.

Reopening downloads while offline needs a trusted **HTTPS** address, which the desktop app can set up through Tailscale. Plain **HTTP** is fine for streaming on a home network you trust, but it isn't encrypted.

## Tech

| Area | Stack |
|---|---|
| Server | Rust, SQLite and FFmpeg, built into the desktop app or run on its own |
| Desktop | Tauri 2, libmpv |
| Interface | React 18, TypeScript, Vite, Zustand, Tailwind CSS for desktop, web, Android TV, Google TV and Fire TV |
| TV clients | Android WebView, React Native for Vega, native Roku SceneGraph |
| Delivery | GitHub Actions, signed desktop updates (`latest.json`), `tv-latest.json`, `SHA256SUMS` |

## Build and test

Needs Node 22.18+, Rust 1.94, FFmpeg with `ffprobe` and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), plus mpv from Homebrew on macOS, 7-Zip on Windows or the [Linux packages CI installs](.github/workflows/ci.yml).

```bash
npm ci
npm run bundle:libmpv && npm run bundle:trailers
npm run app:dev          # desktop app with hot reload
npm test                 # interface tests
npm run test:server      # server tests
npm run generate:api     # after changing server routes or models
```

CI builds every installer and runs the browser, TV, server and desktop checks. Releases are published by running **CI** on `main` with **publish** on; installed apps update from that release.

TruongFlix is licensed under the [MIT License](LICENSE).

<sub>This product uses the TMDB API but is not endorsed or certified by TMDB. IMDb data is for non-commercial use. Music discovery uses Apple Music and iTunes. Platform icons from [Simple Icons](https://simpleicons.org/).</sub>
