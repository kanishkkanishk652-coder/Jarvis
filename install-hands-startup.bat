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
set "BRIDGE_OK="
for /f "usebackq delims=" %%H in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:47821/health' -TimeoutSec 2; if ($r.ok) { 'OK' } } catch {}"`) do (
  set "BRIDGE_OK=%%H"
)

<nul set /p="%PAIR_TOKEN%" | clip >nul 2>nul

echo.
echo ====================================================================
echo   J.A.R.V.I.S. Desktop Hands Auto-Start is Ready!
echo ====================================================================
if "%BRIDGE_OK%"=="OK" (
  echo   Status        : Running silently on http://localhost:47821
) else (
  echo   Status        : Starting up ^(if an older window is open, close it and re-run^)
)
echo   Pairing Token : %PAIR_TOKEN%
echo                   ^(Copied to your clipboard automatically^)
echo   Auto-Start    : Enabled in Windows Startup folder
echo   Network Scope : Local computer only ^(127.0.0.1^)
echo   Emergency Stop: Press Esc anywhere or slam mouse to top-left corner
echo ====================================================================
echo.
echo Next ^(one time only^):
echo   1. In J.A.R.V.I.S., click "Connect Computer".
echo   2. Paste the Pairing Token above.
echo   3. Check "Remember this PC ^& auto-connect" and click Connect.
echo.
echo You can now close this window. Keep this folder in place so Windows
echo can auto-start the bridge after every reboot. To remove auto-start
echo later, run uninstall-hands-startup.bat.
echo.
pause
