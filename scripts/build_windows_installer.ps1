# J.A.R.V.I.S. Stage 7.3 — Production Windows Installer Build Script (NSIS)
# Run on a Windows 10/11 build machine with Rust, MSVC Build Tools, Node.js, and WebView2.
# End users installing the generated .exe do NOT need Rust, Cargo, Node.js, or PowerShell.

[CmdletBinding()]
param(
  [switch]$SkipFrontendBuild,
  [switch]$SkipIcons,
  [string]$ExpectedVersion = "0.7.3"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TauriDir = Join-Path $RepoRoot "src-tauri"
$ConfPath = Join-Path $TauriDir "tauri.conf.json"
$CargoPath = Join-Path $TauriDir "Cargo.toml"
$HooksPath = Join-Path $TauriDir "nsis\installer-hooks.nsh"
$BundleOut = Join-Path $TauriDir "target\release\bundle\nsis"

Write-Host "=== J.A.R.V.I.S. Windows NSIS Installer Build (v$ExpectedVersion) ===" -ForegroundColor Cyan

# 1. Verify required build-machine files
foreach ($p in @($ConfPath, $CargoPath, $HooksPath, (Join-Path $RepoRoot "scripts\jarvis_hands_bridge.py"))) {
  if (-not (Test-Path $p)) {
    throw "Required file missing: $p"
  }
}

# 2. Verify version parity and installer safety settings
$conf = Get-Content -Path $ConfPath -Raw | ConvertFrom-Json
if ($conf.version -ne $ExpectedVersion) {
  throw "tauri.conf.json version ($($conf.version)) does not match expected ($ExpectedVersion)."
}
if ($conf.app.withGlobalTauri -ne $false) {
  throw "Refusing to build: app.withGlobalTauri must remain false."
}
if ($conf.bundle.windows.allowDowngrades -ne $false) {
  throw "Refusing to build: bundle.windows.allowDowngrades must remain false."
}
if ($conf.bundle.resources -match "jarvis_skills\.db|device_vault") {
  throw "Refusing to build: bundle.resources must never bundle user data (jarvis_skills.db or device_vault)."
}

$cargoText = Get-Content -Path $CargoPath -Raw
if ($cargoText -notmatch "version\s*=\s*`"$([regex]::Escape($ExpectedVersion))`"") {
  throw "Cargo.toml version does not match expected ($ExpectedVersion)."
}
if ($cargoText -match "tauri-plugin-shell|tauri-plugin-fs") {
  throw "Refusing to build: forbidden Tauri plugin detected in Cargo.toml."
}

$hooksText = Get-Content -Path $HooksPath -Raw
if ($hooksText -notmatch '\$UpdateMode' -or $hooksText -notmatch 'MB_DEFBUTTON2') {
  throw "NSIS installer hooks missing upgrade protection (`$UpdateMode) or safe default uninstall prompt (MB_DEFBUTTON2)."
}

# 3. Check optional bundled embeddable Python runtime
$bundledPy = Join-Path $TauriDir "runtime\python\python.exe"
if (Test-Path $bundledPy) {
  Write-Host "[OK] Found bundled Python runtime at $bundledPy" -ForegroundColor Green
} else {
  Write-Host "[INFO] Optional bundled Python runtime not present at src-tauri\runtime\python\python.exe." -ForegroundColor Yellow
  Write-Host "       Installer will still build cleanly. End users can chat immediately; mouse/keyboard automation will guide them to install Python 3.12 if needed." -ForegroundColor Yellow
}

# 4. Generate Windows application icons if missing
$icoPath = Join-Path $TauriDir "icons\icon.ico"
if (-not $SkipIcons -and -not (Test-Path $icoPath)) {
  $srcPng = Join-Path $RepoRoot "public\pwa-512x512.png"
  if (-not (Test-Path $srcPng)) {
    throw "Source icon missing: $srcPng"
  }
  Write-Host "Generating Tauri icons from $srcPng..." -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    npx @tauri-apps/cli@2 icon $srcPng
    if ($LASTEXITCODE -ne 0) { throw "Icon generation failed." }
  } finally {
    Pop-Location
  }
}

# 5. Build production frontend bundle
if (-not $SkipFrontendBuild) {
  Write-Host "Building frontend (npm run build)..." -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed." }
  } finally {
    Pop-Location
  }
}

# 6. Build Tauri 2 NSIS installer
Write-Host "Building NSIS installer (npx @tauri-apps/cli@2 build --bundles nsis)..." -ForegroundColor Cyan
Push-Location $RepoRoot
try {
  npx @tauri-apps/cli@2 build --bundles nsis
  if ($LASTEXITCODE -ne 0) { throw "Tauri NSIS build failed." }
} finally {
  Pop-Location
}

Write-Host "=== Build Complete ===" -ForegroundColor Green
if (Test-Path $BundleOut) {
  Get-ChildItem -Path $BundleOut -Filter "*.exe" | ForEach-Object {
    $hash = (Get-FileHash -Path $_.FullName -Algorithm SHA256).Hash
    Write-Host "Installer: $($_.FullName)"
    Write-Host "Size:      $([math]::Round($_.Length / 1MB, 2)) MB"
    Write-Host "SHA-256:   $hash"
  }
}
Write-Host ""
Write-Host "Note: Before distributing publicly, sign the .exe installer with your Authenticode certificate (signtool.exe) to avoid Windows SmartScreen warnings." -ForegroundColor Yellow
