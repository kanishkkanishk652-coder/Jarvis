@echo off
setlocal
title J.A.R.V.I.S. Desktop Hands - Remove Auto-Start
cd /d "%~dp0"

set "SCRIPT_PATH="
if exist "%~dp0scripts\jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0scripts\jarvis_hands_bridge.py"
if exist "%~dp0jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0jarvis_hands_bridge.py"

set "VENV_PY=%~dp0.jarvis-hands-venv\Scripts\python.exe"
if exist "%VENV_PY%" if not "%SCRIPT_PATH%"=="" (
  echo Stopping running Desktop Hands bridge...
  "%VENV_PY%" "%SCRIPT_PATH%" --stop-running --delete-token >nul 2>nul
)

set "TOKEN_FILE=%LOCALAPPDATA%\JarvisDesktopHands\pairing_token"
if exist "%TOKEN_FILE%" (
  del /f /q "%TOKEN_FILE%" >nul 2>nul
)

set "STARTUP_LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\JarvisDesktopHands.lnk"
if exist "%STARTUP_LNK%" (
  del /f /q "%STARTUP_LNK%" >nul 2>nul
  echo Removed Windows Startup shortcut.
) else (
  echo No Windows Startup shortcut was found.
)

echo.
echo J.A.R.V.I.S. Desktop Hands auto-start has been removed and the saved
echo pairing token on this computer was deleted.
echo.
pause
