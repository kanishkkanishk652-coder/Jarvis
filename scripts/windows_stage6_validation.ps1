<#
.SYNOPSIS
  Stage 6.2: Windows 10/11 Release-Readiness Build & Validation Harness for J.A.R.V.I.S.
.DESCRIPTION
  PowerShell 5.1+ compatible validation harness that checks Windows 10/11, Rust/Cargo,
  MSVC Build Tools, WebView2 Runtime, Tauri CLI, project/security configuration,
  Cargo compilation & unit tests, Python bridge/UIA live probes, and optional NSIS packaging.
  No check reports PASS merely because source code exists: unexecuted live Windows security
  and recovery probes are explicitly reported as NOT RUN.
  Saves timestamped logs plus JSON and readable text reports under artifacts/stage6-validation/.
#>
param(
  [switch]$RunCargoTests,
  [switch]$RunNativeTests,
  [switch]$RunStage7Tests,
  [switch]$BuildInstaller,
  [string]$ReportDir = "artifacts\stage6-validation"
)

$ErrorActionPreference = "Continue"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$TauriDir = Join-Path $RepoRoot "src-tauri"
$Timestamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmssZ")
$OutDir = if ([System.IO.Path]::IsPathRooted($ReportDir)) { $ReportDir } else { Join-Path $RepoRoot $ReportDir }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$LogPath = Join-Path $OutDir "stage6-validation-$Timestamp.log"
$JsonPath = Join-Path $OutDir "stage6-validation-$Timestamp.json"
$TextPath = Join-Path $OutDir "stage6-validation-$Timestamp.txt"

$Checks = New-Object System.Collections.Generic.List[object]

function Write-Log {
  param([string]$Message)
  $line = "[$((Get-Date).ToUniversalTime().ToString('o'))] $Message"
  Add-Content -Path $LogPath -Value $line -Encoding UTF8
  Write-Host $line
}

function Add-Check {
  param(
    [string]$Id,
    [string]$Name,
    [ValidateSet("PASS", "FAIL", "NOT RUN")][string]$Status,
    [string]$Detail
  )
  $entry = [ordered]@{
    id     = $Id
    name   = $Name
    status = $Status
    detail = $Detail
  }
  $Checks.Add($entry)
  Write-Log "$Status [$Id] $Name - $Detail"
}

function Save-Reports {
  param([string]$Overall)
  $passCount = ($Checks | Where-Object { $_.status -eq "PASS" }).Count
  $failCount = ($Checks | Where-Object { $_.status -eq "FAIL" }).Count
  $notRunCount = ($Checks | Where-Object { $_.status -eq "NOT RUN" }).Count

  $report = [ordered]@{
    stage       = "7.2"
    generatedAt = (Get-Date).ToUniversalTime().ToString("o")
    overall     = $Overall
    hostOs      = if ($env:OS) { $env:OS } else { [System.Environment]::OSVersion.Platform.ToString() }
    summary     = [ordered]@{
      pass   = $passCount
      fail   = $failCount
      notRun = $notRunCount
      total  = $Checks.Count
    }
    logPath     = $LogPath
    checks      = $Checks
  }

  $report | ConvertTo-Json -Depth 6 | Set-Content -Path $JsonPath -Encoding UTF8

  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add("J.A.R.V.I.S. Stage 6.2 Windows Release-Readiness Report")
  $lines.Add("Generated: $($report.generatedAt)")
  $lines.Add("Overall:   $Overall (PASS=$passCount, FAIL=$failCount, NOT RUN=$notRunCount)")
  $lines.Add("Log:       $LogPath")
  $lines.Add("JSON:      $JsonPath")
  $lines.Add("")
  foreach ($c in $Checks) {
    $lines.Add(("[{0,-7}] {1}: {2} -- {3}" -f $c.status, $c.id, $c.name, $c.detail))
  }
  $lines | Set-Content -Path $TextPath -Encoding UTF8

  Write-Log "Saved JSON report: $JsonPath"
  Write-Log "Saved text report: $TextPath"
  Write-Output ($report | ConvertTo-Json -Depth 6)
}

Write-Log "Starting Stage 6.2 Windows Validation Harness..."

# 1. Detect Windows 10/11
if ($env:OS -ne "Windows_NT") {
  Add-Check "os" "Detect Windows 10/11" "NOT RUN" "Host OS is not Windows_NT; Windows compilation and live Win32 tests cannot execute here."
  Add-Check "rust" "Check Rust and Cargo" "NOT RUN" "Requires Windows 10/11."
  Add-Check "msvc" "Check MSVC Build Tools" "NOT RUN" "Requires Windows 10/11."
  Add-Check "webview2" "Check WebView2 Runtime" "NOT RUN" "Requires Windows 10/11."
  Add-Check "tauri_cli" "Check Tauri CLI" "NOT RUN" "Requires Windows 10/11."
  Add-Check "prereqs" "Verify project & security config" "NOT RUN" "Run on Windows 10/11."
  Add-Check "cargo_tests" "Rust compilation and unit tests" "NOT RUN" "Requires Windows Rust toolchain."
  Add-Check "python_uia_live" "Live Windows UIA event probe" "NOT RUN" "Requires Windows 10/11."
  Add-Check "python_bridge" "Python bridge tests & --named-pipe validation" "NOT RUN" "Run with -RunNativeTests on Windows 10/11."
  Add-Check "native_sendinput" "Live Win32 SendInput synthetic-tag test" "NOT RUN" "Requires interactive Windows desktop test."
  Add-Check "pipe_acl" "Named-pipe owner-only SDDL permissions" "NOT RUN" "Requires running jarvis-desktop.exe on Windows 10/11."
  Add-Check "peer_sid" "Cross-account peer SID rejection" "NOT RUN" "Requires secondary local Windows account test."
  Add-Check "worker_recovery" "Job Object orphan prevention & sleep/resume recovery" "NOT RUN" "Requires live Windows host kill/suspend test."
  Add-Check "dpapi_vault" "Windows DPAPI storage, rotation, entropy, and deletion" "NOT RUN" "Requires Windows 10/11 DPAPI runtime."
  Add-Check "dpapi_revoke" "Credential unavailable after revocation" "NOT RUN" "Requires live Tauri app + control-plane server revocation probe."
  Add-Check "tauri_ipc_auth" "Live Tauri IPC HMAC & unauthorized call rejection" "NOT RUN" "Requires running jarvis-desktop.exe on Windows 10/11."
  Add-Check "cloud_receiver_live" "Live CloudTaskReceiver lease, approval, cancel & reconnect" "NOT RUN" "Requires running Windows agent connected to control plane."
  Add-Check "stage7_node_tests" "Stage 7.1/7.2 and regression Node tests" "NOT RUN" "Run with -RunStage7Tests on Windows 10/11 (or npx tsx directly)."
  Add-Check "nsis_build" "Build NSIS installer" "NOT RUN" "Requires Windows 10/11."
  Save-Reports -Overall "NOT RUN"
  exit 0
}

$osInfo = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction SilentlyContinue
$buildNum = if ($osInfo -and $osInfo.BuildNumber) { [int]$osInfo.BuildNumber } else { 0 }
if ($buildNum -ge 10240) {
  Add-Check "os" "Detect Windows 10/11" "PASS" "$($osInfo.Caption) (Build $buildNum)"
} else {
  Add-Check "os" "Detect Windows 10/11" "FAIL" "Unsupported Windows build: $buildNum (requires Windows 10 build 10240+ or Windows 11)."
}

# 2. Rust and Cargo
$rustc = Get-Command rustc -ErrorAction SilentlyContinue
$cargo = Get-Command cargo -ErrorAction SilentlyContinue
if ($rustc -and $cargo) {
  $rv = (& rustc --version 2>&1) -join " "
  $cv = (& cargo --version 2>&1) -join " "
  Add-Check "rust" "Check Rust and Cargo" "PASS" "$rv | $cv"
} else {
  Add-Check "rust" "Check Rust and Cargo" "FAIL" "Missing rustc or cargo. Install via https://rustup.rs (x86_64-pc-windows-msvc)."
}

# 3. MSVC Build Tools
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$cl = Get-Command cl.exe -ErrorAction SilentlyContinue
$msvcFound = $false
$msvcDetail = "MSVC Build Tools not found. Install Visual Studio Build Tools with 'Desktop development with C++'."
if ($cl) {
  $msvcFound = $true
  $msvcDetail = "cl.exe available at $($cl.Source)"
} elseif (Test-Path $vswhere) {
  $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
  if ($installPath) {
    $msvcFound = $true
    $msvcDetail = "MSVC VC++ tools found at $installPath"
  }
}
$msvcStatus = if ($msvcFound) { "PASS" } else { "FAIL" }
Add-Check "msvc" "Check MSVC Build Tools" $msvcStatus $msvcDetail

# 4. WebView2 Runtime
$wv2Keys = @(
  "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
  "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
)
$wv2Ver = $null
foreach ($k in $wv2Keys) {
  if (Test-Path $k) {
    $pv = (Get-ItemProperty -Path $k -ErrorAction SilentlyContinue).pv
    if ($pv -and $pv -ne "0.0.0.0") { $wv2Ver = $pv; break }
  }
}
if ($wv2Ver) {
  Add-Check "webview2" "Check WebView2 Runtime" "PASS" "Edge WebView2 Runtime version $wv2Ver"
} else {
  Add-Check "webview2" "Check WebView2 Runtime" "FAIL" "WebView2 Runtime not detected in registry. Install Evergreen Bootstrapper."
}

# 5. Tauri CLI
$tauriCliOk = $false
$tauriDetail = "Tauri CLI not detected locally. Use 'npx @tauri-apps/cli@2 --version' during build."
$cargoTauri = & cargo tauri --version 2>&1
if ($LASTEXITCODE -eq 0) {
  $tauriCliOk = $true
  $tauriDetail = ($cargoTauri -join " ")
} else {
  $npx = Get-Command npx -ErrorAction SilentlyContinue
  if ($npx) {
    $npxVer = & npx --no-install @tauri-apps/cli --version 2>&1
    if ($LASTEXITCODE -eq 0) {
      $tauriCliOk = $true
      $tauriDetail = "npx @tauri-apps/cli: " + ($npxVer -join " ")
    } else {
      $tauriDetail = "npx available, @tauri-apps/cli not cached locally yet."
    }
  }
}
$tauriStatus = if ($tauriCliOk) { "PASS" } else { "NOT RUN" }
Add-Check "tauri_cli" "Check Tauri CLI" $tauriStatus $tauriDetail

# 6. Project prerequisites & security config assertions
$requiredPaths = @(
  (Join-Path $RepoRoot "package.json"),
  (Join-Path $TauriDir "Cargo.toml"),
  (Join-Path $TauriDir "tauri.conf.json"),
  (Join-Path $TauriDir "capabilities\default.json"),
  (Join-Path $TauriDir "src\ipc_protocol.rs"),
  (Join-Path $TauriDir "src\ipc.rs"),
  (Join-Path $TauriDir "src\win_native.rs"),
  (Join-Path $TauriDir "src\worker_lifecycle.rs"),
  (Join-Path $TauriDir "src\device_vault.rs"),
  (Join-Path $TauriDir "src\control_plane_broker.rs"),
  (Join-Path $RepoRoot "public\pwa-512x512.png"),
  (Join-Path $RepoRoot "scripts\jarvis_hands_bridge.py")
)
$missing = $requiredPaths | Where-Object { -not (Test-Path $_) }
$configErrors = New-Object System.Collections.Generic.List[string]
if ($missing.Count -eq 0) {
  try {
    $cargoText = Get-Content -Path (Join-Path $TauriDir "Cargo.toml") -Raw
    if ($cargoText -match "tauri-plugin-shell" -or $cargoText -match "tauri-plugin-fs") {
      $configErrors.Add("Forbidden shell/fs Tauri plugin found in Cargo.toml.")
    }
    if (-not ($cargoText -match "Win32_Security_Cryptography") -or -not ($cargoText -match "Win32_Networking_WinHttp")) {
      $configErrors.Add("Cargo.toml missing Win32_Security_Cryptography or Win32_Networking_WinHttp features for Stage 7.2 DPAPI broker.")
    }
    $vaultText = Get-Content -Path (Join-Path $TauriDir "src\device_vault.rs") -Raw
    $vaultCodeOnly = ($vaultText -split "`n" | Where-Object { $_ -notmatch "^\s*//" }) -join "`n"
    if ($vaultCodeOnly -match "CRYPTPROTECT_LOCAL_MACHINE") {
      $configErrors.Add("device_vault.rs must NOT use CRYPTPROTECT_LOCAL_MACHINE (CurrentUser scope required).")
    }
    $confObj = Get-Content -Path (Join-Path $TauriDir "tauri.conf.json") -Raw | ConvertFrom-Json
    if ($confObj.app.withGlobalTauri -ne $false) {
      $configErrors.Add("tauri.conf.json must keep app.withGlobalTauri=false.")
    }
    if (-not ($confObj.app.security.csp -like "*frame-ancestors 'none'*")) {
      $configErrors.Add("tauri.conf.json CSP missing frame-ancestors 'none'.")
    }
    $capObj = Get-Content -Path (Join-Path $TauriDir "capabilities\default.json") -Raw | ConvertFrom-Json
    if ($capObj.permissions.Count -ne 1 -or $capObj.permissions[0] -ne "core:default") {
      $configErrors.Add("capabilities/default.json must grant only core:default.")
    }
    # Stage 7.3 NSIS installer & version parity checks
    if ($cargoText -notmatch "version\s*=\s*`"$([regex]::Escape($confObj.version))`"") {
      $configErrors.Add("tauri.conf.json version ($($confObj.version)) does not match Cargo.toml version.")
    }
    if ($confObj.bundle.windows.allowDowngrades -ne $false) {
      $configErrors.Add("tauri.conf.json must keep bundle.windows.allowDowngrades=false.")
    }
    if (($confObj.bundle.resources -join ",") -match "jarvis_skills\.db|device_vault") {
      $configErrors.Add("bundle.resources must never bundle user data (jarvis_skills.db or device_vault).")
    }
    $hooksFile = Join-Path $TauriDir "nsis\installer-hooks.nsh"
    if (-not (Test-Path $hooksFile)) {
      $configErrors.Add("Missing Stage 7.3 NSIS hooks file: src-tauri/nsis/installer-hooks.nsh.")
    } else {
      $hooksText = Get-Content -Path $hooksFile -Raw
      if ($hooksText -notmatch '\$UpdateMode' -or $hooksText -notmatch 'MB_DEFBUTTON2') {
        $configErrors.Add("NSIS hooks must skip deletion on upgrade (`$UpdateMode) and default uninstall prompt to Keep Data (MB_DEFBUTTON2).")
      }
    }
  } catch {
    $configErrors.Add("Failed parsing Tauri configuration: $($_.Exception.Message)")
  }
}

$icoPath = Join-Path $TauriDir "icons\icon.ico"
if ($missing.Count -gt 0) {
  Add-Check "prereqs" "Verify project & security config" "FAIL" ("Missing files: " + ($missing -join ", "))
} elseif ($configErrors.Count -gt 0) {
  Add-Check "prereqs" "Verify project & security config" "FAIL" ($configErrors -join " | ")
} else {
  $icoNote = if (Test-Path $icoPath) { "icons/icon.ico present." } else { "icons/icon.ico will be generated before NSIS build." }
  Add-Check "prereqs" "Verify project & security config" "PASS" "Files and least-privilege config verified. $icoNote"
}

# 7. Rust compilation & unit tests
if ($RunCargoTests -and $rustc -and $cargo -and $msvcFound) {
  Push-Location $TauriDir
  try {
    Write-Log "Running: cargo check --all-targets"
    $checkOut = & cargo check --all-targets 2>&1
    $checkCode = $LASTEXITCODE
    Add-Content -Path $LogPath -Value ($checkOut | Out-String) -Encoding UTF8
    if ($checkCode -ne 0) {
      Add-Check "cargo_tests" "Rust compilation and unit tests" "FAIL" "cargo check failed (exit=$checkCode). See $LogPath."
    } else {
      Write-Log "Running: cargo test -- --nocapture"
      $testOut = & cargo test -- --nocapture 2>&1
      $testCode = $LASTEXITCODE
      Add-Content -Path $LogPath -Value ($testOut | Out-String) -Encoding UTF8
      if ($testCode -ne 0) {
        Add-Check "cargo_tests" "Rust compilation and unit tests" "FAIL" "cargo test failed (exit=$testCode). See $LogPath."
        Add-Check "dpapi_vault" "Windows DPAPI storage, rotation, entropy, and deletion" "FAIL" "cargo test failed before confirming DPAPI unit test."
      } else {
        Add-Check "cargo_tests" "Rust compilation and unit tests" "PASS" "cargo check and cargo test passed."
        $testJoined = $testOut -join "`n"
        if ($testJoined -match "dpapi_roundtrip_rotation_and_delete_on_windows.*ok") {
          Add-Check "dpapi_vault" "Windows DPAPI storage, rotation, entropy, and deletion" "PASS" "Native CurrentUser DPAPI protect/unprotect/rotate/entropy/delete test passed."
        } else {
          Add-Check "dpapi_vault" "Windows DPAPI storage, rotation, entropy, and deletion" "NOT RUN" "DPAPI unit test output marker not observed in cargo test output."
        }
      }
    }
  } finally {
    Pop-Location
  }
} else {
  $why = if (-not $RunCargoTests) { "Pass -RunCargoTests to execute." } else { "Skipped due to missing Rust/MSVC prerequisites." }
  Add-Check "cargo_tests" "Rust compilation and unit tests" "NOT RUN" $why
  Add-Check "dpapi_vault" "Windows DPAPI storage, rotation, entropy, and deletion" "NOT RUN" $why
}

# 8-12. Live Windows Python/UIA probes + explicitly honest NOT RUN manual/live OS tests
if ($RunNativeTests -and $rustc -and $cargo -and $msvcFound) {
  Push-Location $RepoRoot
  try {
    $py = Get-Command python -ErrorAction SilentlyContinue
    if ($py) {
      Write-Log "Running scripts/windows_uia_events_validation.py..."
      $uiaOut = & python scripts\windows_uia_events_validation.py 2>&1
      $uiaCode = $LASTEXITCODE
      Add-Content -Path $LogPath -Value ($uiaOut | Out-String) -Encoding UTF8
      $uiaStatus = if ($uiaCode -eq 0) { "PASS" } else { "FAIL" }
      Add-Check "python_uia_live" "Live Windows UIA event probe" $uiaStatus "windows_uia_events_validation.py exit=$uiaCode"

      Write-Log "Running Python --help and --named-pipe CLI validation + test-hands-bridge.py..."
      & python scripts\jarvis_hands_bridge.py --help 2>&1 | Out-Null
      $helpCode = $LASTEXITCODE
      & python scripts\jarvis_hands_bridge.py --named-pipe "\\.\pipe\jarvis-hands-bad!name" 2>&1 | Out-Null
      $badPipeCode = $LASTEXITCODE
      $pyOut = & python scripts\test-hands-bridge.py 2>&1
      $pyCode = $LASTEXITCODE
      Add-Content -Path $LogPath -Value ($pyOut | Out-String) -Encoding UTF8
      if ($helpCode -eq 0 -and $badPipeCode -ne 0 -and $pyCode -eq 0) {
        Add-Check "python_bridge" "Python bridge tests & --named-pipe validation" "PASS" "--help exit=0, bad pipe rejected (exit=$badPipeCode), test-hands-bridge.py exit=0."
      } else {
        Add-Check "python_bridge" "Python bridge tests & --named-pipe validation" "FAIL" "help=$helpCode, badPipe=$badPipeCode, bridgeTests=$pyCode."
      }
    } else {
      Add-Check "python_uia_live" "Live Windows UIA event probe" "NOT RUN" "Python not found on PATH."
      Add-Check "python_bridge" "Python bridge tests & --named-pipe validation" "NOT RUN" "Python not found on PATH."
    }

    # Never report PASS for live OS security/input/recovery probes that are not executed by this script
    Add-Check "native_sendinput" "Live Win32 SendInput synthetic-tag test" "NOT RUN" "Requires interactive Windows desktop test verifying dwExtraInfo=0x4A415256."
    Add-Check "pipe_acl" "Named-pipe owner-only SDDL permissions" "NOT RUN" "Requires inspecting live pipe DACL created by jarvis-desktop.exe (expected D:P(A;;GA;;;OW)(A;;GA;;;SY))."
    Add-Check "peer_sid" "Cross-account peer SID rejection" "NOT RUN" "Requires connection attempt from a secondary local Windows account; must be rejected by EqualSid."
    Add-Check "worker_recovery" "Job Object orphan prevention & sleep/resume recovery" "NOT RUN" "Requires force-terminating jarvis-desktop.exe with an attached Python worker and testing OS suspend/resume."
  } finally {
    Pop-Location
  }
} else {
  $why = if (-not $RunNativeTests) { "Pass -RunNativeTests on Windows 10/11 to run live Python/UIA probes." } else { "Skipped due to missing prerequisites." }
  Add-Check "python_uia_live" "Live Windows UIA event probe" "NOT RUN" $why
  Add-Check "python_bridge" "Python bridge tests & --named-pipe validation" "NOT RUN" $why
  Add-Check "native_sendinput" "Live Win32 SendInput synthetic-tag test" "NOT RUN" $why
  Add-Check "pipe_acl" "Named-pipe owner-only SDDL permissions" "NOT RUN" $why
  Add-Check "peer_sid" "Cross-account peer SID rejection" "NOT RUN" $why
  Add-Check "worker_recovery" "Job Object orphan prevention & sleep/resume recovery" "NOT RUN" $why
}

# Stage 7.2 live checks that require the running jarvis-desktop.exe + backend server
Add-Check "dpapi_revoke" "Credential unavailable after revocation" "NOT RUN" "Requires revoking a paired Windows device against a live server and verifying DPAPI blob deletion."
Add-Check "tauri_ipc_auth" "Live Tauri IPC HMAC & unauthorized call rejection" "NOT RUN" "Requires running jarvis-desktop.exe and testing tampered/missing HMAC headers."
Add-Check "cloud_receiver_live" "Live CloudTaskReceiver lease, approval, cancel & reconnect" "NOT RUN" "Requires live Windows agent paired to control-plane server."

# Optional Node.js Stage 7.1 / 7.2 + regression tests
if ($RunStage7Tests) {
  Push-Location $RepoRoot
  try {
    $npx = Get-Command npx -ErrorAction SilentlyContinue
    if ($npx) {
      $suiteList = @(
        "scripts\test-stage7-2-native-security.ts",
        "scripts\test-stage7-1-hardening.ts",
        "scripts\test-stage7-control-plane.ts",
        "scripts\test-phase1c.ts",
        "scripts\test-execution-provider.ts",
        "scripts\test-stage3-fast-path.ts"
      )
      $allNodeOk = $true
      $failedList = New-Object System.Collections.Generic.List[string]
      foreach ($s in $suiteList) {
        Write-Log "Running: npx tsx $s"
        $out = & npx tsx $s 2>&1
        $code = $LASTEXITCODE
        Add-Content -Path $LogPath -Value ($out | Out-String) -Encoding UTF8
        if ($code -ne 0) {
          $allNodeOk = $false
          $failedList.Add($s)
        }
      }
      if ($allNodeOk) {
        Add-Check "stage7_node_tests" "Stage 7.1/7.2 and regression Node tests" "PASS" "All $($suiteList.Count) suites passed."
      } else {
        Add-Check "stage7_node_tests" "Stage 7.1/7.2 and regression Node tests" "FAIL" ("Failed: " + ($failedList -join ", "))
      }
    } else {
      Add-Check "stage7_node_tests" "Stage 7.1/7.2 and regression Node tests" "NOT RUN" "npx not found on PATH."
    }
  } finally {
    Pop-Location
  }
} else {
  Add-Check "stage7_node_tests" "Stage 7.1/7.2 and regression Node tests" "NOT RUN" "Pass -RunStage7Tests to execute."
}

# 13. Build NSIS installer
if ($BuildInstaller -and $rustc -and $cargo -and $msvcFound) {
  Push-Location $RepoRoot
  try {
    if (-not (Test-Path $icoPath)) {
      Write-Log "Generating icons from public/pwa-512x512.png..."
      $iconOut = & npx --yes @tauri-apps/cli@2 icon public\pwa-512x512.png 2>&1
      Add-Content -Path $LogPath -Value ($iconOut | Out-String) -Encoding UTF8
    }
    Write-Log "Running: npx @tauri-apps/cli@2 build --bundles nsis"
    $buildOut = & npx --yes @tauri-apps/cli@2 build --bundles nsis 2>&1
    $buildCode = $LASTEXITCODE
    Add-Content -Path $LogPath -Value ($buildOut | Out-String) -Encoding UTF8
    if ($buildCode -eq 0) {
      $bundleDir = Join-Path $TauriDir "target\release\bundle\nsis"
      Add-Check "nsis_build" "Build NSIS installer" "PASS" "NSIS installer built under $bundleDir"
    } else {
      Add-Check "nsis_build" "Build NSIS installer" "FAIL" "tauri build --bundles nsis failed (exit=$buildCode). See $LogPath."
    }
  } finally {
    Pop-Location
  }
} else {
  $why = if (-not $BuildInstaller) { "Pass -BuildInstaller to build the NSIS installer." } else { "Skipped due to missing Rust/MSVC prerequisites." }
  Add-Check "nsis_build" "Build NSIS installer" "NOT RUN" $why
}

$hasFail = ($Checks | Where-Object { $_.status -eq "FAIL" }).Count -gt 0
$allPass = ($Checks | Where-Object { $_.status -eq "PASS" }).Count -eq $Checks.Count
$overall = if ($hasFail) { "FAIL" } elseif ($allPass) { "PASS" } else { "PARTIAL" }
Save-Reports -Overall $overall

if ($hasFail) {
  exit 1
}
exit 0
