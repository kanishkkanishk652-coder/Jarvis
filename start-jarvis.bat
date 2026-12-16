@echo off
title J.A.R.V.I.S. Command Center
cd /d "%~dp0"

if not exist "node_modules" (
  echo Installing J.A.R.V.I.S. dependencies...
  call npm install
)

if not exist ".env" (
  echo First-time setup: configure your AI key...
  call npm run setup
)

echo Starting J.A.R.V.I.S. on http://localhost:3000 ...
start "" cmd /c "timeout /t 3 >nul && start chrome --app=http://localhost:3000 || start msedge --app=http://localhost:3000 || start http://localhost:3000"
call npm run dev
