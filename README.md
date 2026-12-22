<div align="center">

<img src="docs/app-icon.png" width="96" alt="TruongFlix app icon">

# TruongFlix

Organize your movies, shows and music on one computer and play them from your desktop, browser or TV.

<p>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-macOS.dmg"><img src="docs/downloads/macos.svg" alt="Download for macOS on Apple silicon"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Windows-Setup.exe"><img src="docs/downloads/windows.svg" alt="Download for Windows x64"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-x64.AppImage"><img src="docs/downloads/linux-x64.svg" alt="Download the Linux x64 AppImage"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-arm64.AppImage"><img src="docs/downloads/linux-arm64.svg" alt="Download the Linux ARM64 AppImage"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Server.tar.gz"><img src="docs/downloads/server.svg" alt="Download the standalone video server"></a>
</p>
<p>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/android-tv.svg" alt="Download the Android TV APK"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/google-tv.svg" alt="Download the Google TV APK"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk"><img src="docs/downloads/fire-os.svg" alt="Download the Fire TV APK for Fire OS"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Vega.vpkg"><img src="docs/downloads/vega-os.svg" alt="Download the Fire TV package for Vega OS"></a>
  <a href="https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Roku.zip"><img src="docs/downloads/roku.svg" alt="Download the Roku channel ZIP"></a>
</p>

[![CI](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/iant4093/TruongFlix?label=latest&color=555555)](https://github.com/iant4093/TruongFlix/releases/latest)

</div>

Choose folders on your computer or NAS and TruongFlix builds a library with posters, cast, ratings and episode guides. Each profile has its own watchlist and playback history. Turn on **Settings → Devices → Browser access** to start a movie on the desktop and finish it on the couch.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/1-library.webp" alt="Charge above six films with saved progress in the Linux desktop app"><p align="center"><sub><b>Continue Watching</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/2-posters.webp" alt="The movie library in poster view with filters and sorting controls"><p align="center"><sub><b>All titles</b></sub></p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/3-movie.webp" alt="Big Buck Bunny with a resume button, ratings and subtitle options"><p align="center"><sub><b>Movie details</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/4-player.webp" alt="Spring paused with a preview of another scene above the timeline"><p align="center"><sub><b>Timeline previews</b></sub></p></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/5-music.webp" alt="The top US songs on Apple Music with album covers and chart positions"><p align="center"><sub><b>Music charts</b></sub></p></td>
    <td width="50%"><img src="docs/screenshots/6-android-tv.webp" alt="The Daily Dweebs poster with Pick another focused in the Android TV emulator"><p align="center"><sub><b>Surprise me on TV</b></sub></p></td>
  </tr>
</table>

<sub>Captured on Linux and in the Android TV emulator with [Blender Open Movies](https://video.blender.org/c/blender_open_movies/videos). [Spring](https://studio.blender.org/projects/spring/pages/about/) © Blender Foundation | [cloud.blender.org/spring](https://cloud.blender.org/spring) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).</sub>

## Features

- Filter your **library**, build collections, queue titles or let **Surprise me** pick a film.
- Use the **built-in player** to find subtitles, switch audio tracks and preview scenes as you seek.
- **Stream** compatible files directly or let the host convert them on demand with FFmpeg and HLS.
- Navigate with a remote or gamepad and check button mappings in **TV controls**.
- Browse your **music** by album, build playlists, follow synced lyrics and explore Apple Music charts.
- Watch **Live TV** from your own channel sources, with multiview on the desktop.
- Manage **downloads** in the built-in torrent client and organize games on Windows.
- Opt into **signed desktop updates** that install when the app is idle.

## Install

- **On macOS** (Apple silicon, macOS 15+), open the DMG and drag TruongFlix to Applications. The app uses an ad hoc signature without Apple notarization. If macOS blocks the first launch, verify the download before choosing **System Settings → Privacy & Security → Open Anyway**.
- **On Windows** (x64, Windows 10 or 11), run the setup EXE. If SmartScreen appears, compare the file’s hash with [SHA256SUMS](https://github.com/iant4093/TruongFlix/releases/latest/download/SHA256SUMS) before continuing.
- **On Linux**, allow the AppImage to run as a program in its file properties, then open it. On Debian 13 or Ubuntu 24.04 you can also install the [x64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-x64.deb) or [ARM64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-arm64.deb) with `sudo apt install ./TruongFlix-Linux-x64.deb`, using the matching filename.
- **TV and web** need a running host. Open **Settings → Devices** for the browser address, access code and TV download QR codes. Follow the [TV setup guide](tv/README.md) to sideload the right package.
- **Headless servers** can run the [standalone video server](server/README.md) with Node.js or Docker. Use the desktop app for music, metadata matching and library administration.

To update automatically, enable **Settings → About → Install updates automatically**. Linux needs a writable AppImage for this option. DEB upgrades need administrator approval.

## Tech

| Area | Stack |
|---|---|
| Desktop | Tauri 2, Rust, SQLite, libmpv, FFmpeg |
| Frontend | React 18, TypeScript, Vite, Zustand, Tailwind CSS |
| TV | Android WebView, React Native for Vega, Roku SceneGraph |
| Delivery | GitHub Actions, signed desktop updates (`latest.json`), `tv-latest.json`, `SHA256SUMS` |

## Build and test

Use Node.js 22.18+, Rust 1.94 and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Install mpv with Homebrew on macOS, 7-Zip on Windows or the [Linux build dependencies](.github/workflows/ci.yml) including `libmpv-dev`. Local builds may ask for a [TMDB API key](https://developer.themoviedb.org/docs/getting-started) during setup.

```bash
npm ci
npm run bundle:libmpv
npm run bundle:trailers
npm test
node --test server/server.test.mjs
npm run build
(cd src-tauri && cargo test --locked)
npm run app:dev
```

[CI](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml) tests and packages app changes on `main`. Run **CI** on `main` with **publish** enabled to release the next `3.0.x` patch.

TruongFlix is licensed under the [MIT License](LICENSE).

<sub>This product uses the TMDB API but is not endorsed or certified by TMDB. IMDb data is for non-commercial use. Music charts and artwork come from Apple Music and iTunes. Platform icons from [Simple Icons](https://simpleicons.org/).</sub>
