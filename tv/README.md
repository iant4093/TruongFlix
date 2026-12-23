# TruongFlix on TV

Play from a running TruongFlix desktop app or [standalone server](../server/README.md). Download the package for your TV’s operating system and sideload it using the instructions below. Check which operating system your Fire TV runs before choosing a package.

| Device | Download | How to install |
|---|---|---|
| Android TV or Google TV | [APK](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk) | Open the APK in a file manager and approve the [installation permission](https://developer.android.com/distribute/marketing-tools/alternative-distribution). |
| Fire TV with Fire OS | [APK](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk) | Use [Android Debug Bridge](https://developer.amazon.com/docs/fire-tv/installing-and-running-your-app.html) on a computer. |
| Fire TV with Vega OS | [VPKG](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Vega.vpkg) | Use an Amazon developer account and the [Vega SDK](https://developer.amazon.com/docs/vega/2.0/developer-mode). |
| Roku | [ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Roku.zip) | Enroll as a Roku developer and use the [developer installer](https://developer.roku.com/dev/docs/developer-setup). |

## Connect to your library

1. Connect the TV and server to the same trusted network. If you host on a computer, turn on **Settings → Devices → Browser access**. The **Install TV apps** section has download links and QR codes.
2. Pick a nearby or saved server. If yours is missing, enter a hostname or IP address such as `media.local` or `192.168.1.20`. Include the port if it differs from `8732`. For HTTPS, use the full address.
3. Choose phone sign-in and scan the QR code if shown. You can also enter the temporary code under **Link a device** in the owner’s profile menu on a signed-in browser. Check the device and code before approving. The code expires in two minutes.
4. You can always enter the six-digit access code from **Devices** or the standalone server’s `TF_CODE` instead. Choose your profile and enter its PIN if prompted.

Nearby discovery works on the same private network. Guest Wi-Fi, Docker or a firewall can block UDP broadcasts on port `8733`. If a saved address now belongs to a different server, verify the address, forget the old entry and sign in again.

Android TV, Google TV and both Fire TV versions use the web player served by your host. The **Compatibility player** on Android and Fire OS provides simpler playback on older devices. Roku uses a native channel with the same profiles, watch progress, collections and queues. Online discovery, subtitles and download requests depend on the services and permissions your host provides.

## Fire TV and Roku setup

**Fire OS** uses the same APK as Android TV. Enable ADB debugging on the TV, install [Android platform tools](https://developer.android.com/tools/releases/platform-tools) on your computer and replace the example IP address below with the TV’s. Approve the connection on the TV before installing.

```sh
adb connect 192.168.1.40:5555
adb install -r TruongFlix-TV.apk
adb disconnect 192.168.1.40:5555
```

**Vega OS** takes a different package. [Enable Developer Mode](https://developer.amazon.com/docs/vega/2.0/developer-mode), authenticate with your Amazon developer account and connect the TV using the Vega CLI. Run Amazon’s [install command](https://developer.amazon.com/docs/vega/2.0/run-apps) from your download folder.

```sh
vega device install-app --packagePath TruongFlix-Vega.vpkg
```

**Roku** allows one sideloaded app at a time. Installing TruongFlix replaces any other sideloaded app. After enrolling, [activate developer mode](https://developer.roku.com/dev/docs/developer-setup) with the Roku remote.

1. Press **Home** three times, **Up** twice, then **Right → Left → Right → Left → Right**.
2. Note the address shown on the TV. Enable the installer, review the terms and choose a password.
3. After the Roku restarts, open that address in a browser on the same network. Sign in as `rokudev` with your password. Upload the ZIP without extracting it, then select **Install**.

## Controls and updates

Use the D-pad to move, **OK** to select and **Back** to close a menu or return to the previous screen. To type with a controller on desktop or in a browser, focus the search box or party code and press **A**. Select **Done** to apply the text or press **B** to discard it. On a TV, the system keyboard may open instead.

- **Android TV, Google TV and Fire TV** have a button tester under **TV controls → Test buttons**. With a mapped gamepad, **A** selects, **B** goes back, **Y** searches and the bumpers change tabs. **Start** plays or pauses and the triggers seek.
- **Roku** has **Test remote or controller** on the profile screen. On a featured title, use **Rewind** and **Fast Forward** to cycle through picks. Choose **+** to add a title to My List or the checkmark to remove it. While browsing, press **✱** for filters, shelves, Surprise me and Watch Together. Press **Play** on a poster to start the title or **OK** to see details. During a video, press **OK** to play or pause, **Left** or **Right** to jump 10 seconds, and **Up**, **Down** or **✱** for playback options.

To change server settings, open **Manage Profiles** on the profile screen, enter the owner PIN, then choose **Server settings**. Select **Save changes** to apply your edits. Settings fixed by the host are locked.

During playback, open **Settings** for chapters, speed, the sleep timer and quality. Available options depend on the title, player and your role in a watch party. **Queue** stays beside **Settings**. On Roku, open **Playback options** first. **Back** returns to the previous menu.

To move a video, open the same profile on both screens. Choose **Move playback** in the player or **Move playback or control** on Roku, then pick the receiving screen. The first player waits for the other device to confirm playback. For voices or captions that arrive too early or late, open the audio and subtitle controls and adjust timing. On Roku, choose **Audio and subtitle sync**.

Gamepad support depends on which buttons the TV passes through to the app. Some TVs send only remote keys.

On Android and Fire OS, press **Menu** to open the server screen. Choose **Install update** when available and confirm on the TV. If installation is blocked, repeat the APK steps above. On Vega OS and Roku, sideload the new VPKG or ZIP when prompted.

## Build from source

From the repository root, use the following tools for your target.

- **Android and Fire OS** use a JDK, Android SDK platform 36 and build tools 35.0.0. Set `ANDROID_HOME` and run `tv/android/build.sh`. The APK in `dist/` uses a temporary test key unless you supply `TV_KEYSTORE` and `TV_STOREPASS`. Keep the same key for upgrades.
- **Vega OS** uses Node.js and Vega SDK 2.0.15159. In `tv/vega`, run `npm ci --ignore-scripts`, `npm run check` and `npm run build -- --target armv7`. See the [release build](../.github/scripts/build-vega.sh) for version flags.
- **Roku** packages with `(cd tv/roku && zip -r ../TruongFlix-Roku.zip manifest source components images)`. The [TV tests](tests) exercise the packaged channel and remote navigation.
