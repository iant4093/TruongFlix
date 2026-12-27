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

Point TruongFlix at your media folders. It groups episodes by season, matches movies with posters and cast, and builds a music library from your album tags and covers. Start an episode on your computer and pick up where you left off on the TV.

Host your library in the desktop app or run the [standalone server](server/README.md) on macOS, Windows, Linux or a compatible NAS. Connect from another computer, a browser or a [TV](tv/README.md). Profiles, watch history, playlists and queues stay with the server.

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

- **Find something to watch.** Browse by genre, actor or release year. Save titles to My List, build collections or let Surprise me pick from your library.
- **Continue watching.** Movies and TV each show their own unfinished titles. The Library brings both together. Use the same profile on two screens to move playback or control the other player.
- **Give everyone a profile.** Keep separate watch histories and recommendations. Set PINs and choose which folders each viewer can see.
- **Stream from one library.** Play compatible files directly. If a screen only needs a different container or audio track, the server can keep the original H.264 picture. Choose a lower quality for slower connections.
- **Control playback.** Preview scenes, switch audio tracks, find subtitles and skip intros. Open Settings for chapters, speed, a sleep timer and quality. Queue stays one button away.
- **Watch together.** Start a party from the player and share the code with another viewer on your server. Play, pause and seek together.
- **Listen to your music.** Browse albums and artists, make playlists, rearrange the queue and follow synced lyrics.
- **Follow new releases.** Save upcoming movies and series from the online catalog. If the host allows downloads, request a movie or have new episodes added as they arrive.

## Install

### Full desktop app

Choose the desktop app to watch on this computer, host your library, or connect to another server. Add your media folders during setup. If you used the v3 desktop app, update normally, even if you enabled browser access.

- **On macOS** (Apple silicon, macOS 15+), open the DMG and drag TruongFlix to Applications. The app uses an ad hoc signature without Apple notarization. If macOS blocks the first launch, verify the download before choosing **System Settings → Privacy & Security → Open Anyway**.
- **On Windows** (x64, Windows 10 or 11), run the setup EXE. If SmartScreen appears, compare the file’s hash with [SHA256SUMS](https://github.com/iant4093/TruongFlix/releases/latest/download/SHA256SUMS) before continuing.
- **On Linux**, allow the AppImage to run as a program in its file properties, then open it. On Debian 13 or Ubuntu 24.04 you can also install the [x64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-x64.deb) or [ARM64 DEB](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Linux-arm64.deb) with `sudo apt install ./TruongFlix-Linux-x64.deb`, using the matching filename.

For automatic desktop updates, enable **Settings → About → Install updates automatically**. On Linux, automatic installation requires a writable AppImage. DEB upgrades need administrator approval.

#### Portable desktop

- **Windows x64** — Extract the entire [portable ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Windows-Portable-x64.zip) to a writable folder and open `TruongFlix.exe`. Keep `TruongFlix.portable` next to the executable. Windows needs the WebView2 Runtime.
- **Linux x64 or ARM64** — Create an empty directory beside the AppImage with the same filename followed by `.home`, such as `TruongFlix-Linux-x64.AppImage.home`. Keep the two together. An adjacent `.config` directory also enables portable storage.

Profiles, settings, the library database and cache stay with the portable copy. Passwords and API keys use this computer’s credential store. Enter them again on a new computer. Keep the drive private and quit before unplugging it. On Windows, keep the same folder layout when the drive letter changes.

For updates, quit first. Extract a new ZIP over the Windows program files, keeping your data and downloads, or replace the Linux AppImage under its original name. Portable copies leave the installed app’s library, startup preferences and file associations alone.

### Server only

Use the standalone server to host a library without keeping a desktop app open. It serves the web player and shares the same library with desktop and TV clients.

- **[macOS 15+ on Apple silicon](server/README.md#macos-on-apple-silicon)** — Extract the ZIP and open `Start.command`. For automatic startup, use `Install Service.command`.
- **[Windows x64](server/README.md#windows-x64)** — Extract the ZIP and open `Start.cmd`, or install it as a Windows service for automatic startup.
- **[Linux or NAS](server/README.md#linux-or-nas)** — The archive includes both x64 and ARM64 builds. Install FFmpeg and run `start.sh`, or use [Docker](server/README.md#docker).

**Already using the desktop app?** Update it normally. If you want to move hosting to a dedicated server, [import a desktop backup](server/README.md#move-from-the-desktop-app) before starting the new library. The [v3 upgrade steps](server/README.md#back-up-or-upgrade) apply only to existing standalone servers and Docker installations.

### Connect another screen

Keep the host running. On a desktop host, enable **Settings → Devices → Browser access** to see the address and six-digit access code. For a standalone server, use its network address and the code you set at startup.

- **Desktop** — Choose **Connect to a server** during setup or **Settings → Devices → Connect to another server** later. Select a nearby or saved server. **Connect on startup** opens it automatically. Videos use the built-in desktop player by default. From the profile menu, choose **Switch server** or **This computer** to change libraries.
- **TV** — Install the app using the [TV setup and remote guide](tv/README.md), then select your server. Android TV, Google TV and Fire OS use the APK. Vega OS uses the VPKG and Roku uses the ZIP.
- **Web** — Open the full server address in a browser or scan the address QR code in **Devices**.

Nearby servers appear on the same local network. If yours is missing, enter the hostname or IP address in the desktop or TV app. Include the port if it differs from `8732`. Use the full URL for HTTPS.

Sign in with the access code and choose a profile. To avoid typing the access code on a TV, choose **Sign in with your phone**. Scan the QR code or enter the temporary code under **Link a device** on an already signed-in owner profile. Check the screen and code before approving.

### Add TruongFlix to your phone

On your home Wi-Fi, scan the QR code under **Settings → Devices → Browser access**, or open the web address printed by your standalone server. No Tailscale account is needed on your LAN. A `truongflix-….local` name can follow the computer when its IP changes. If your network blocks local names, choose **Use IP address** to display another QR code or use the server’s numeric address.

- **iPhone** — In Safari, choose **Share → Add to Home Screen**, turn on **Open as Web App** if shown, then tap **Add**.
- **Android** — In Chrome, open the menu and choose **Add to Home screen → Install**. If Chrome offers a shortcut, it opens the site in your browser.

Open the new icon and sign in there before saving movies or episodes. Keep using the same address and app. Switching between an IP, a hostname and HTTPS can put you in a separate browser library.

Use a trusted **HTTPS** address for full installation and offline reopening. The desktop app supports optional Tailscale HTTPS. On a trusted LAN, **HTTP** supports streaming and saved videos in the open tab, but sends codes and streams unencrypted. If the server goes offline, TruongFlix retries automatically. Eligible profiles can open completed downloads while disconnected.

### Play from another computer

Update both the host and the desktop app for the full set of controls. In the built-in player, open **Settings → Quality** to change the stream, use the subtitle menu to search and adjust captions, or start **Watch Together**. You can also cast to a compatible Chromecast or DLNA device on your network. **Open in VLC** uses VLC installed on the computer you’re watching from.

**Mini player** lets you browse the connected library using the server’s web player. Expand the video to return to the built-in player. Leave a watch party before using Mini, casting or switching players.

### Manage a server remotely

From the profile picker on a connected desktop, web browser or TV, choose **Manage Profiles**, enter the owner PIN and open **Server settings**. Change the server name, nearby discovery, automatic scans, playback defaults and download permissions. Choose **Save changes** to apply them. Media folders, network addresses and service credentials stay on the host.

## Tech

| Area | Stack |
|---|---|
| Shared server | Rust, SQLite and FFmpeg, embedded in the desktop app or run separately on macOS, Windows or Linux |
| Desktop | Tauri 2, libmpv, native file and device access |
| Shared frontend | React 18, TypeScript, Vite, Zustand and Tailwind CSS for desktop, web, Android TV, Google TV and Fire TV |
| TV clients | Android WebView, React Native for Vega, native Roku SceneGraph with server-provided menus |
| Delivery | GitHub Actions, signed desktop updates (`latest.json`), `tv-latest.json`, `SHA256SUMS` |

## Build and test

Use Node.js 22.18+, Rust 1.94, FFmpeg with `ffprobe` and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Install mpv with Homebrew on macOS, 7-Zip on Windows or the [Linux build dependencies](.github/workflows/ci.yml) including `libmpv-dev`. Local builds may ask for a [TMDB API key](https://developer.themoviedb.org/docs/getting-started) during setup.

```bash
npm ci
npm run bundle:libmpv
npm run bundle:trailers
npm test
npm run test:server
npm run build
(cd src-tauri && cargo test --locked)
npm run app:dev
```

The desktop and standalone servers share the [Rust API](server/src/protocol.rs). After changing its routes or models, run `npm run generate:api` and commit the generated [TypeScript types](src/lib/serverTypes.ts). CI checks that they match.

For local testing of H.264 remuxing, run `node scripts/bundle-remux.mjs`. This builds the bundled FFmpeg helper from pinned source. The [release workflow](.github/workflows/ci.yml) shows the required compiler and build tools for each platform.

[CI](https://github.com/iant4093/TruongFlix/actions/workflows/ci.yml) builds the installers and runs the browser, TV and desktop checks on `main`. It also tests the extracted servers, Windows and macOS service upgrades and recovery, and a Windows library restored on macOS. Run **CI** on the same commit with **publish** enabled to release the tested `4.0.x` build.

TruongFlix is licensed under the [MIT License](LICENSE).

<sub>This product uses the TMDB API but is not endorsed or certified by TMDB. IMDb data is for non-commercial use. Music discovery uses Apple Music and iTunes. Platform icons from [Simple Icons](https://simpleicons.org/).</sub>
