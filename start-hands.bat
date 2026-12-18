@echo off
title J.A.R.V.I.S. Desktop Hands Bridge
cd /d "%~dp0"

set "SCRIPT_PATH="
if exist "%~dp0scripts\jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0scripts\jarvis_hands_bridge.py"
if exist "%~dp0jarvis_hands_bridge.py" set "SCRIPT_PATH=%~dp0jarvis_hands_bridge.py"

if "%SCRIPT_PATH%"=="" (
  echo Could not find jarvis_hands_bridge.py next to this file or in scripts\.
  echo Download jarvis_hands_bridge.py into the same folder as start-hands.bat and run again.
  pause
  exit /b 1
)

set "PY_CMD="
where py >nul 2>nul && set "PY_CMD=py -3"
if "%PY_CMD%"=="" (
  where python >nul 2>nul && set "PY_CMD=python"
)

if "%PY_CMD%"=="" (
  echo Python 3 is required to run J.A.R.V.I.S. Desktop Hands.
  echo Install Python 3 from https://www.python.org/downloads/ ^(check "Add Python to PATH"^) and try again.
  pause
  exit /b 1
)

set "VENV_DIR=%~dp0.jarvis-hands-venv"
if not exist "%VENV_DIR%\Scripts\python.exe" (
  echo Creating isolated Python environment...
  %PY_CMD% -m venv "%VENV_DIR%"
  if errorlevel 1 (
    echo Failed to create virtual environment.
    pause
    exit /b 1
  )
)

echo Checking required packages (pyautogui, pillow, mss)...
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

if exist "%~dp0jarvis_hands_bridge (1).py" (
  echo Note: Found "jarvis_hands_bridge (1).py" in this folder. If you downloaded a newer version, delete the old "jarvis_hands_bridge.py" and rename the newer file to "jarvis_hands_bridge.py".
  echo.
)

echo.
"%VENV_DIR%\Scripts\python.exe" "%SCRIPT_PATH%" --persist-token --replace %*
pause
