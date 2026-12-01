@echo off
title UK Train Tracker - build location file
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org
  pause
  exit /b 1
)

if "%~1"=="" (
  node scripts\build-locations.cjs
) else (
  node scripts\build-locations.cjs --bplan "%~1"
)

echo.
pause
