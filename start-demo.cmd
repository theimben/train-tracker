@echo off
title UK Train Tracker (demo)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed on this PC.
  echo Download it from https://nodejs.org - choose the LTS version,
  echo install it, then run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo.
  echo First-time setup. This takes about a minute...
  echo.
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo Setup failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

echo.
echo Starting the map - your browser will open in a few seconds.
echo Keep this window open while you use the map.
echo To stop: close this window.
echo.
node server.js --demo --speed=5 --open
pause
