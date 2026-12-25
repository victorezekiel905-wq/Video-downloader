# Downloads the engine binaries the Windows app bundles into bin/:
#   yt-dlp.exe  - the download engine (1,000+ sites)
#   ffmpeg.exe, ffprobe.exe - joins video + audio, converts to MP3
# Run from the project root:  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null

Write-Host 'Downloading yt-dlp...'
Invoke-WebRequest 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile (Join-Path $bin 'yt-dlp.exe')

# The ready-unpacked build starts much faster (no self-unpacking on every run): the app uses it first.
Write-Host 'Downloading yt-dlp (fast-start folder build)...'
$yz = Join-Path $env:TEMP 'swiftcipher-ytdlp-win.zip'
Invoke-WebRequest 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_win.zip' -OutFile $yz
$sums = (Invoke-WebRequest 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS' -UseBasicParsing).Content -split "`n" | Where-Object { $_ -match '\syt-dlp_win\.zip\s*$' }
if (((($sums | Select-Object -First 1).Trim() -split '\s+')[0]) -ne (Get-FileHash $yz -Algorithm SHA256).Hash.ToLower()) { throw 'yt-dlp_win.zip checksum mismatch' }
$yd = Join-Path $bin 'yt-dlp-win'
if (Test-Path $yd) { Remove-Item -Recurse -Force $yd }
Expand-Archive $yz $yd
Remove-Item -Force $yz

Write-Host 'Downloading ffmpeg...'
$zip = Join-Path $env:TEMP 'swiftcipher-ffmpeg.zip'
$tmp = Join-Path $env:TEMP 'swiftcipher-ffmpeg'
Invoke-WebRequest 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $zip
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
Expand-Archive $zip $tmp
$ff = Get-ChildItem $tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
Copy-Item $ff.FullName, (Join-Path $ff.DirectoryName 'ffprobe.exe') $bin
Remove-Item -Recurse -Force $tmp, $zip

Write-Host 'Done. Engine version:' (& (Join-Path $bin 'yt-dlp.exe') --version)
