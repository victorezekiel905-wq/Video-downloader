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

Write-Host 'Downloading ffmpeg...'
$zip = Join-Path $env:TEMP 'clipfetch-ffmpeg.zip'
$tmp = Join-Path $env:TEMP 'clipfetch-ffmpeg'
Invoke-WebRequest 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $zip
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
Expand-Archive $zip $tmp
$ff = Get-ChildItem $tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
Copy-Item $ff.FullName, (Join-Path $ff.DirectoryName 'ffprobe.exe') $bin
Remove-Item -Recurse -Force $tmp, $zip

Write-Host 'Done. Engine version:' (& (Join-Path $bin 'yt-dlp.exe') --version)
