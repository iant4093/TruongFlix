# TruongFlix on TV

Choose the package for your TV’s operating system. All four packages install directly from [GitHub Releases](https://github.com/iant4093/TruongFlix/releases/latest). Keep the host computer running while you watch.

| Device | Download | How to install |
|---|---|---|
| Android TV or Google TV | [APK](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk) | Open the APK in a file manager and approve the [installation permission](https://developer.android.com/distribute/marketing-tools/alternative-distribution). |
| Fire TV with Fire OS | [APK](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-TV.apk) | Use [Android Debug Bridge](https://developer.amazon.com/docs/fire-tv/installing-and-running-your-app.html) on a computer. |
| Fire TV with Vega OS | [VPKG](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Vega.vpkg) | Use an Amazon developer account and the [Vega SDK](https://developer.amazon.com/docs/vega/2.0/developer-mode). |
| Roku | [ZIP](https://github.com/iant4093/TruongFlix/releases/latest/download/TruongFlix-Roku.zip) | Enroll as a Roku developer and use the [developer installer](https://developer.roku.com/dev/docs/developer-setup). |

## Connect to your library

1. On the desktop, turn on **Settings → Devices → Browser access**. Choose your platform under **Install TV apps** for a download link, QR code and setup instructions.
2. Put the TV and host on the same trusted network. Enter the address shown on the desktop, including `http://` or `https://` and the port. Use the host’s network address, since `localhost` on the TV refers to the TV itself.
3. Enter the six-digit code, choose a profile and enter its PIN if prompted. With the [standalone server](../server/README.md), use the server address and `TF_CODE`.

Android TV, Google TV and Fire TV load the host’s web interface. If an older Android device struggles with the web player, choose **Compatibility player** on the server screen. Roku has its own interface for browsing and playing media. Manage folders, scans and server settings on the desktop.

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

- Navigate with the D-pad, select with **OK** and return with **Back**. In the shared interface, open **TV controls → Test buttons** to check what the device sends.
- On Android, **A** selects, **B** goes back, **Y** searches and the shoulder buttons change tabs. On Roku, press **Up**, **Down** or **✱** during playback for track options.
- The apps check for new releases. On Android and Fire OS, open the server screen with **Menu**, choose **Install update** and confirm on the TV. If the system blocks installation, repeat the APK steps above. On Vega OS and Roku, sideload the new package when prompted.

## Build from source

From the repository root, use the following tools for your target.

- **Android and Fire OS** use a JDK, Android SDK platform 36 and build tools 35.0.0. Set `ANDROID_HOME` and run `tv/android/build.sh`. The APK in `dist/` uses a temporary test key unless you supply `TV_KEYSTORE` and `TV_STOREPASS`. Keep the same key for upgrades.
- **Vega OS** uses Node.js and Vega SDK 2.0.15159. In `tv/vega`, run `npm ci --ignore-scripts`, `npm run check` and `npm run build -- --target armv7`. See the [release build](../.github/scripts/build-vega.sh) for version flags.
- **Roku** packages with `(cd tv/roku && zip -r ../TruongFlix-Roku.zip manifest source components images)`. The [TV tests](tests) exercise the packaged channel and remote navigation.
