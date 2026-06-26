# Build Stem Rack Windows beta installer (NSIS .exe) — app + Connect VST3 + beta library pack.
# Run on Windows 10/11 x64 with Node 20+, Visual Studio 2022 Build Tools, CMake.
#
# Usage (from v2\):
#   npm run dist:win
#
$ErrorActionPreference = 'Stop'

$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Dist = Join-Path $Root 'distribution\windows'
$Out = Join-Path $Dist 'output'
$Send = Join-Path $Dist 'send-to-testers'
$Res = Join-Path $Dist 'resources'
$MacRes = Join-Path $Root 'distribution\macos\resources'
$Vst3Src = Join-Path $Root 'bridge-plugin\build\StemRackConnect_artefacts\Release\VST3\Stem Rack Connect.vst3'
$Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version

function Log($msg) { Write-Host "`n[dist] $msg" }

if ($env:OS -notlike '*Windows*') {
  throw 'Windows build machine required — run this script on Windows 10/11 x64.'
}

Set-Location $Root

Log 'Checking prerequisites…'
foreach ($cmd in @('node', 'npm', 'cmake')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    throw "Missing $cmd — install Node 20+ and Visual Studio 2022 Build Tools (with C++ workload)."
  }
}

Log 'Installing dependencies…'
npm ci

Log 'Building native engine + SQLite…'
npm run setup

Log 'Building Stem Rack Connect VST3 (Release)…'
$PluginBuild = Join-Path $Root 'bridge-plugin\build'
if (-not (Test-Path $Vst3Src)) {
  if (-not (Test-Path $PluginBuild)) {
    cmake -S (Join-Path $Root 'bridge-plugin') -B $PluginBuild -G 'Visual Studio 17 2022' -A x64
  }
  cmake --build $PluginBuild --config Release --target StemRackConnect_VST3 -j
}
if (-not (Test-Path $Vst3Src)) {
  throw "VST3 build failed — missing $Vst3Src"
}

Log 'Cleaning stale installers from tree…'
Get-ChildItem -Path $Send -Filter 'StemRack-*.exe' -ErrorAction SilentlyContinue | Remove-Item -Force
Get-ChildItem -Path $Out -Filter 'StemRack-*.exe' -ErrorAction SilentlyContinue | Remove-Item -Force

Log 'Preparing beta library pack…'
New-Item -ItemType Directory -Force -Path $Res | Out-Null
$BetaDest = Join-Path $Res 'Beta.stemrack'
$BetaMac = Join-Path $MacRes 'Beta.stemrack'
if (Test-Path $BetaDest) {
  Log "Using existing $BetaDest"
} elseif (Test-Path $BetaMac) {
  Copy-Item -Force $BetaMac $BetaDest
  Log "Copied beta pack from macOS resources"
} else {
  $env:ELECTRON_RUN_AS_NODE = '1'
  try {
    & electron (Join-Path $Root 'scripts\export-beta-pack.js')
    if (Test-Path $BetaMac) { Copy-Item -Force $BetaMac $BetaDest }
    Log 'Exported beta pack from local library'
  } catch {
    Log 'WARNING: No Beta.stemrack — installer will ship without bundled sounds.'
    Log '  Populate your library, run: npm run export:beta-pack, then rebuild.'
  }
}

Log 'Packaging Electron app…'
npx electron-builder --win nsis --config (Join-Path $Dist 'electron-builder.config.js')

$Setup = Get-ChildItem -Path $Out -Filter "StemRack-$Version-Windows-x64.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $Setup) {
  $Setup = Get-ChildItem -Path $Out -Filter 'StemRack-*-Windows-*.exe' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
if (-not $Setup) {
  throw "electron-builder did not produce StemRack-*-Windows-*.exe in $Out"
}

New-Item -ItemType Directory -Force -Path $Send | Out-Null
Get-ChildItem -Path $Send -Filter 'StemRack-*.exe' -ErrorAction SilentlyContinue | Remove-Item -Force
Copy-Item -Force $Setup.FullName $Send
Copy-Item -Force (Join-Path $Dist 'send-to-testers\INSTALL.txt') $Send

$Manifest = Join-Path $Send 'update-manifest.json'
$SetupName = $Setup.Name
@{
  version = $Version
  installerUrl = "REPLACE_WITH_PUBLIC_URL_TO_$SetupName"
  pkgUrl = "REPLACE_WITH_PUBLIC_URL_TO_$SetupName"
  notes = 'Stem Cutter MP3 intro fix, weave stretch fix, weave waveforms. Set installerUrl to the hosted .exe link, upload this file, then point update-channel.json manifestUrl here.'
} | ConvertTo-Json -Depth 4 | Set-Content -Path $Manifest -Encoding UTF8

Log 'Done.'
Log "  Installer: $($Setup.FullName)"
Log "  Tester folder: $Send\"
Log "  Update manifest: $Manifest"
Log '  Give testers: double-click the .exe, then open Stem Rack from the Start menu.'
Log '  FL Studio: load Stem Rack Connect (VST3), rescan if needed.'
