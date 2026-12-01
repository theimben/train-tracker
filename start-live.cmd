@echo off
title UK Train Tracker (live)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org
  pause
  exit /b 1
)

if not exist ".env" (
  echo.
  echo Your marketplace details have not been entered yet.
  echo Double-click setup-credentials.cmd first, then come back here.
  echo.
  pause
  exit /b 1
)

if not exist "data\locations.json" (
  echo.
  echo The location file is missing, so trains cannot be placed on the map.
  echo.
  echo Download BPLAN Geography from the Rail Data Marketplace, then
  echo double-click build-locations.cmd. Then come back here.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo First-time setup, about a minute...
  call npm install --no-audit --no-fund
)

echo.
echo Starting with live data. Keep this window open.
echo.
node server.js --open
pause
