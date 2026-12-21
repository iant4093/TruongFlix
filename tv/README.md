# TruongFlix on TV

Use the server address including its port, then the six-digit access code. Desktop hosts show both under Settings → Devices. The standalone server uses TF_CODE. Use HTTPS or a trusted private network. Each client has profile and PIN selection, library navigation, episode selection, playback and progress. The browser app offers the full Library menus.

## Android TV and Fire TV

Run `tv/android/build.sh` with a JDK and Android SDK platform 36, build tools 35.0.0. Set ANDROID_HOME if needed. The script verifies the APK signature. For local testing it signs with an ephemeral test key. For repeat installations set TV_KEYSTORE to an existing single-key Java keystore and TV_STOREPASS to its password before building. Install with `adb install -r dist/TruongFlix-TV.apk` on a connected development device.

## Apple TV

On macOS with Xcode and the tvOS simulator SDK, run `tv/apple/build.sh` then `xcrun simctl install booted dist/TruongFlix.app` with an Apple TV simulator running. For a physical Apple TV, use the Swift source in a tvOS 17 app target in Xcode, enable local network access using the plist entries here and select your signing team. Use a local hostname such as http://computer.local:8732 or an HTTPS endpoint.

## Roku

Use the TruongFlix-Roku.zip release asset with the Roku developer installer. To build from source, run `cd tv/roku && zip -r ../TruongFlix-Roku.zip manifest source components images`. The remote opens the server address entry and access code keyboard. Back returns to the previous screen.
