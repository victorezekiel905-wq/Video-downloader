# Swift Cipher

Download videos and audio from YouTube, TikTok, Instagram, Facebook, X and 1,000+ more sites.
Free apps for **Windows** and **Android**, plus a landing website.

All downloading happens on the user's own device, using [yt-dlp](https://github.com/yt-dlp/yt-dlp)
and ffmpeg. There is no server, so no hosting costs and no single server IP for sites to block.

## Project layout

| Folder | What it is |
|---|---|
| `src/` | Windows desktop app (Electron) |
| `android/` | Android app (Kotlin + [youtubedl-android](https://github.com/JunkFood02/youtubedl-android)) |
| `website/` | Static landing page with the download buttons |
| `scripts/` | Setup helpers |
| `bin/` | Engine binaries for Windows (not in git; created by `scripts/setup.ps1`) |

## Windows app

Requires Node.js 20+.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1   # downloads yt-dlp + ffmpeg into bin\
npm install
npm start                                                     # run in development
npm run dist                                                  # build dist\Swift Cipher Setup x.y.z.exe
```

Notes:
- yt-dlp is copied to `%APPDATA%\swiftcipher\bin` on first run and updates itself every 12 hours.
- YouTube needs a JavaScript runtime. The app's own executable is used for this
  (`ELECTRON_RUN_AS_NODE` + `--js-runtimes node:<app exe>`), so users don't need Node installed.
- yt-dlp runs with `--encoding utf-8` so emoji in video titles don't break file names.

## Android app

Requires JDK 17 and the Android SDK (platform 35, build-tools 35).

```powershell
cd android
gradle assembleRelease
# APKs: app\build\outputs\apk\release\ (one per phone type + a universal APK)
```

Release signing reads `android/keystore.properties`, which is not in git:

```properties
storeFile=clipfetch-release.jks
storePassword=...
keyAlias=clipfetch
keyPassword=...
```

> **Keep the signing key (`.jks`) and its passwords backed up somewhere safe.**
> Android only installs updates signed with the same key.

Notes:
- youtubedl-android 0.18.x bundles Python, ffmpeg and QuickJS (the JavaScript runtime YouTube needs).
- Finished files are saved to `Download/Swift Cipher` via MediaStore (no storage permission on Android 10+).
- Downloads run in a foreground service, so they continue when the app is closed.

## Website

Plain HTML/CSS in `website/`. It can be hosted free on Cloudflare Pages, Netlify or GitHub Pages.
The download buttons point at this repository's **latest GitHub Release**, so the website never needs
changing for a new version, wherever it is hosted:

`https://github.com/victorezekiel905-wq/Video-downloader/releases/latest/download/<file>`

## Releasing a new version

1. Bump the version in `package.json` and in `android/app/build.gradle.kts` (`versionCode` + 1, `versionName`).
2. Build: `npx electron-builder --win nsis --x64` and, in `android/`, `gradle assembleRelease`.
3. Create a GitHub Release (tag `vX.Y.Z`) and attach the files with **exactly these names**
   (the website links depend on them):

   | Release file | Built file |
   |---|---|
   | `SwiftCipher-Setup.exe` | `dist\SwiftCipher-Setup-X.Y.Z.exe` |
   | `SwiftCipher-android.apk` | `android\app\build\outputs\apk\release\app-arm64-v8a-release.apk` |
   | `SwiftCipher-android-32bit.apk` | `android\app\build\outputs\apk\release\app-armeabi-v7a-release.apk` |
   | `SwiftCipher-android-universal.apk` | `android\app\build\outputs\apk\release\app-universal-release.apk` (any phone, larger) |

4. Database changes: run the new file in `backend/supabase/migrations/` in the Supabase SQL Editor.
   Edge Function changes: `npx supabase functions deploy <name> --no-verify-jwt`.

## Legal

Only download content you own or have permission to use. Swift Cipher does not host any videos and
is not affiliated with any of the sites it supports. Downloading DRM-protected or private content
is not supported.
