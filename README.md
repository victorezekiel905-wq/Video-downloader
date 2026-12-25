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
The installers are too big for some hosts (GitHub's file limit is 100 MB), so publish them as
GitHub Release assets and point the download buttons at those URLs.

## Legal

Only download content you own or have permission to use. Swift Cipher does not host any videos and
is not affiliated with any of the sites it supports. Downloading DRM-protected or private content
is not supported.
