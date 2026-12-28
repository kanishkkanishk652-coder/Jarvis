@echo off
setlocal
title J.A.R.V.I.S. Desktop Hands - One-Time Auto-Start Setup
cd /d "%~dp0"

set "SCRIPT_PATH="
if exist "%~dp0scripts\jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0scripts\jarvis_hands_bridge.py"
if exist "%~dp0jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0jarvis_hands_bridge.py"

if "%SCRIPT_PATH%"=="" (
  echo Could not find jarvis_hands_bridge.py next to this file or in scripts\.
  echo Put jarvis_hands_bridge.py and install-hands-startup.bat in the same folder and double-click again.
  echo.
  pause
  exit /b 1
)

if exist "%~dp0jarvis_hands_bridge (1).py" (
  echo Note: Found "jarvis_hands_bridge (1).py" in this folder.
  echo If that is the newer download, delete the older "jarvis_hands_bridge.py" and rename the newer file to "jarvis_hands_bridge.py".
  echo.
)

set "PY_CMD="
where py >nul 2>nul && set "PY_CMD=py -3"
if "%PY_CMD%"=="" (
  where python >nul 2>nul && set "PY_CMD=python"
)

if "%PY_CMD%"=="" (
  echo Python 3 is required to run J.A.R.V.I.S. Desktop Hands.
  echo Install Python 3 from https://www.python.org/downloads/ ^(check "Add Python to PATH"^) and run this again.
  echo.
  pause
  exit /b 1
)

set "VENV_DIR=%~dp0.jarvis-hands-venv"
if not exist "%VENV_DIR%\Scripts\python.exe" (
  echo [1/4] Creating isolated Python environment...
  %PY_CMD% -m venv "%VENV_DIR%"
  if errorlevel 1 (
    echo Failed to create virtual environment.
    pause
    exit /b 1
  )
) else (
  echo [1/4] Isolated Python environment already ready.
)

echo [2/4] Checking required packages (pyautogui, pillow, mss)...
"%VENV_DIR%\Scripts\python.exe" -c "import pyautogui, PIL, mss" >nul 2>nul
if errorlevel 1 (
  "%VENV_DIR%\Scripts\python.exe" -m pip install --upgrade pip
  "%VENV_DIR%\Scripts\python.exe" -m pip install pyautogui pillow mss
  if errorlevel 1 (
    echo Package installation failed. Check your internet connection and retry.
    pause
    exit /b 1
  )
)

echo [3/4] Preparing saved pairing token and Windows login startup...
"%VENV_DIR%\Scripts\python.exe" "%SCRIPT_PATH%" --stop-running >nul 2>nul

set "PAIR_TOKEN="
for /f "usebackq delims=" %%T in (`.jarvis-hands-venv\Scripts\python.exe "%SCRIPT_PATH%" --init-token`) do (
  set "PAIR_TOKEN=%%T"
)

if "%PAIR_TOKEN%"=="" (
  echo Failed to create pairing token.
  pause
  exit /b 1
)

set "PYW_EXE=%VENV_DIR%\Scripts\pythonw.exe"
if not exist "%PYW_EXE%" set "PYW_EXE=%VENV_DIR%\Scripts\python.exe"

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "STARTUP_LNK=%STARTUP_DIR%\JarvisDesktopHands.lnk"
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

set "J_LNK=%STARTUP_LNK%"
set "J_PYW=%PYW_EXE%"
set "J_SCRIPT=%SCRIPT_PATH%"
set "J_DIR=%SCRIPT_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:J_LNK); $s.TargetPath = $env:J_PYW; $s.Arguments = ([char]34) + $env:J_SCRIPT + ([char]34) + ' --persist-token --quiet'; $s.WorkingDirectory = $env:J_DIR; $s.Description = 'J.A.R.V.I.S. Desktop Hands Local Bridge'; $s.Save()"
if errorlevel 1 (
  echo Could not create the Windows Startup shortcut automatically.
  pause
  exit /b 1
)

echo [4/4] Starting Desktop Hands silently in the background...
start "" "%PYW_EXE%" "%SCRIPT_PATH%" --persist-token --replace --quiet

timeout /t 2 /nobreak >nul
set "BRIDGE_STATUS=STARTUP_FAILURE"
set "BRIDGE_DETAIL=NO_LISTENER"
set "J_PAIR_TOKEN=%PAIR_TOKEN%"
for /f "usebackq tokens=1,2 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:47821/health' -Headers @{ Authorization = 'Bearer ' + $env:J_PAIR_TOKEN } -TimeoutSec 3; if ($r -and $r.ok -eq $true -and $r.authorized -eq $true) { 'RUNNING|VERIFIED' } elseif ($r -and $r.ok -eq $true) { 'MISMATCH|WRONG_TOKEN' } else { 'STARTUP_FAILURE|INVALID_RESPONSE' } } catch { $busy = $false; try { $c = New-Object System.Net.Sockets.TcpClient; $ar = $c.BeginConnect('127.0.0.1', 47821, $null, $null); if ($ar.AsyncWaitHandle.WaitOne(350) -and $c.Connected) { $busy = $true }; $c.Close() } catch {}; if ($busy) { 'STARTUP_FAILURE|PORT_OCCUPIED' } else { 'STARTUP_FAILURE|NO_LISTENER' } }"`) do (
  set "BRIDGE_STATUS=%%A"
  set "BRIDGE_DETAIL=%%B"
)
set "J_PAIR_TOKEN="

echo.
if "%BRIDGE_STATUS%"=="RUNNING" (
  <nul set /p="%PAIR_TOKEN%" | clip >nul 2>nul
  echo ====================================================================
  echo   J.A.R.V.I.S. Desktop Hands Auto-Start is Ready!
  echo ====================================================================
  echo   Status        : RUNNING ^(http://localhost:47821, token verified^)
  echo   Pairing Token : %PAIR_TOKEN%
  echo                   ^(Copied to your clipboard automatically^)
  echo   Auto-Start    : Enabled in Windows Startup folder
  echo   Network Scope : Local computer only ^(127.0.0.1^)
  echo   Emergency Stop: Press Esc anywhere or slam mouse to top-left corner
  echo ====================================================================
  echo.
  echo Next:
  echo   1. In J.A.R.V.I.S., click "Connect Computer".
  echo   2. Paste the Pairing Token above ^(Ctrl+V^).
  echo   3. Optionally check "Remember bridge URL on this browser" and click Connect.
  echo      ^(For security, the token stays in browser memory and clears on refresh.^)
  echo.
  echo You can now close this window. Keep this folder in place so Windows
  echo can auto-start the bridge after every reboot. To remove auto-start
  echo later, run uninstall-hands-startup.bat.
  echo.
  pause
  exit /b 0
)

if "%BRIDGE_STATUS%"=="MISMATCH" (
  echo ====================================================================
  echo   J.A.R.V.I.S. Desktop Hands - MISMATCH ^(Not Ready^)
  echo ====================================================================
  echo   Status        : MISMATCH - an existing Desktop Hands bridge is
  echo                   already occupying port 47821 with a DIFFERENT token.
  echo   Clipboard     : Not updated ^(token was NOT copied because the
  echo                   running bridge rejected it^).
  echo   Auto-Start    : Startup shortcut configured for future logins.
  echo.
  echo Fix:
  echo   1. Close any open Desktop Hands window ^(or end python.exe/pythonw.exe
  echo      in Task Manager^).
  echo   2. Re-run install-hands-startup.bat.
  echo ====================================================================
  echo.
  pause
  exit /b 1
)

echo ====================================================================
echo   J.A.R.V.I.S. Desktop Hands - STARTUP FAILURE ^(Not Ready^)
echo ====================================================================
if "%BRIDGE_DETAIL%"=="PORT_OCCUPIED" (
  echo   Status        : STARTUP FAILURE - another program is occupying
  echo                   port 47821 and did not answer as Desktop Hands.
) else if "%BRIDGE_DETAIL%"=="INVALID_RESPONSE" (
  echo   Status        : STARTUP FAILURE - port 47821 returned an unexpected
  echo                   response instead of a valid Desktop Hands health check.
) else (
  echo   Status        : STARTUP FAILURE - the bridge did not respond on
  echo                   http://127.0.0.1:47821 after launching.
)
echo   Clipboard     : Not updated ^(token was NOT copied^).
echo   Auto-Start    : Startup shortcut configured for future logins.
echo.
echo Fix:
echo   1. Check whether another service or python.exe/pythonw.exe is using
echo      port 47821 ^(netstat -ano ^| findstr :47821^).
echo   2. Close conflicting processes and re-run install-hands-startup.bat.
echo ====================================================================
echo.
pause
exit /b 1

