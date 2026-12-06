# Android

NODAL for Android is the same app in a different shell. The interface is the desktop renderer, unchanged apart from a narrow-screen layout, and the code that runs in Electron's main process on desktop runs inside the app's WebView, behind small shims. A native plugin does what the operating system has to: key storage, encrypted files, network requests and file pickers.

Status: early preview. It builds and is meant for testing on your own phone. It is not in an app store, and APKs are not in the releases yet.

<table>
  <tr>
    <td width="25%"><img src="../assets/screenshots/android-chat-light.png" alt="A conversation on a phone"></td>
    <td width="25%"><img src="../assets/screenshots/android-conversations-light.png" alt="The conversation drawer"></td>
    <td width="25%"><img src="../assets/screenshots/android-controls-light.png" alt="The conversation controls sheet"></td>
    <td width="25%"><img src="../assets/screenshots/android-security-light.png" alt="Security settings on Android"></td>
  </tr>
</table>

## How it is put together

| Desktop | Android |
| --- | --- |
| Electron window + main process, joined by IPC | One WebView. `src/mobile/backend/electron-shim.ts` stands in for `ipcMain`, `ipcRenderer` and `contextBridge`, so `src/main/ipc/*` and `src/preload/index.ts` run unchanged |
| SQLite through better-sqlite3 (SQLCipher) | SQLite compiled to WebAssembly (`@sqlite.org/sqlite-wasm`, with FTS5), wrapped in the same API (`src/mobile/backend/sqlite.ts`). The whole database is saved as one file, encrypted with a key held by the Android Keystore |
| API keys in the OS keyring via `safeStorage` | API keys in a file encrypted with a Keystore key. They go into the native plugin and never come back: requests carry a reference, and the plugin swaps in the key only for the host it was saved for |
| `fetch` from the main process, `connect-src 'none'` in the window | The WebView's CSP allows only its own files. Provider requests go through the plugin, which streams the reply back. The provider-host allowlist is kept |
| Passphrase vault (scrypt + SQLCipher) | Not available yet. Data is still encrypted at rest by the Keystore key. Encrypted `.nodalx` exports work and open on desktop too |
| Save and open dialogs | Android's document picker |

Code: `src/mobile/` (entry point, backend shims), `android/` (the Capacitor project and `NodalNativePlugin.java`), `vite.mobile.config.ts`, `capacitor.config.ts`.

## Build a debug APK

### Requirements

The app itself runs on Android 8.0 (API 26) and newer, with an up-to-date Android System WebView (Chrome 94 or later).

- Node.js 24 and npm, as for desktop.
- JDK 21. Android Studio ships one; or install Temurin 21.
- The Android SDK. The easiest way is [Android Studio](https://developer.android.com/studio): install it, open it once, and let it download the SDK. Then make sure `ANDROID_HOME` points at the SDK (on Windows usually `%LOCALAPPDATA%\Android\Sdk`).

### Steps

```bash
npm install
npm run android:apk
```

That builds the web bundle into `out/mobile`, copies it into `android/` (`cap sync`), and runs Gradle. The APK ends up at:

```
android/app/build/outputs/apk/debug/app-debug.apk
```

On Windows, if Gradle cannot find the SDK, set it for the session first:

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
npm run android:apk
```

### Install it on a phone

1. On the phone, turn on **Developer options** and **USB debugging**.
2. Connect it by USB and accept the prompt on the phone.
3. Install:

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Or open the project in Android Studio (`npm run android:open`) and press Run.

CI also builds the debug APK on every push and keeps it for three days as the `nodal-android-debug` artifact of the run.

## Release APKs

A tagged release attaches a signed `NODAL-android.apk` once the signing key is in the repository's Actions secrets. Without them, the release job prints a notice and the release carries no APK.

| Secret | What it holds |
| --- | --- |
| `NODAL_ANDROID_KEYSTORE_BASE64` | The keystore file, base64-encoded |
| `NODAL_ANDROID_KEYSTORE_PASSWORD` | The keystore's password |
| `NODAL_ANDROID_KEY_ALIAS` | The alias of the key in it |
| `NODAL_ANDROID_KEY_PASSWORD` | The key's password |

Make the keystore once and keep a copy somewhere safe: an installed app only accepts updates signed with the same key, so losing it means users have to uninstall (and lose their data) to update.

```bash
keytool -genkeypair -v -keystore nodal-release.jks -alias nodal -keyalg RSA -keysize 4096 -validity 10000
```

To build a signed APK locally, set `NODAL_ANDROID_KEYSTORE` to the keystore's path and the other three variables as above, then run `./gradlew assembleRelease` in `android/`.

### While working on it

- `npm run mobile:build` rebuilds only the web bundle; `npm run cap:sync` also copies it into `android/`.
- The narrow layout can be tried in the desktop app too: the drawer and the inspector sheet take over below 768 px wide (the desktop window itself never gets that narrow).
- WebView debugging is off in `capacitor.config.ts`. Turn `webContentsDebuggingEnabled` on locally to inspect the app from `chrome://inspect`.
- `npm run mobile:build && node scripts/screenshots.mjs --android` retakes the Android screenshots in `assets/screenshots`. It opens `out/mobile` in a phone-sized Electron window (`scripts/android-preview`), with a stand-in for the native plugin, against the local demo server. On Linux without a display, run it under `xvfb-run -s "-screen 0 1600x2200x24"`.

## Local model servers

LM Studio and Ollama presets point at `127.0.0.1`, which on a phone means the phone itself; the app says so when you pick one. To use a server on your PC, put the PC's LAN address in the base URL (for example `http://192.168.1.20:11434/v1`) and make the server listen on the network, not just localhost. As on desktop, plain http is allowed only for this device and private network addresses, and an API key is never sent over plain http anywhere else.

## Not done yet

- Passphrase encryption (the vault) and its auto-lock.
- Voice input has not been tried on a phone.
- Not yet run on a real phone: it is tested in CI and in the phone-sized preview.
- No published APK (until the signing secrets are added), store listing or update channel.
- The app icon and splash screen are still Capacitor's defaults.
