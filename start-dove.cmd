@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Dove] Node.js 24+ was not found on PATH.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [Dove] Dependencies are missing. Run "pnpm install" first.
  pause
  exit /b 1
)

if not exist ".temp" mkdir ".temp"

echo [Dove] Starting local daemon...
node src\cli.ts start >".temp\start-url.tmp"
if errorlevel 1 (
  if exist ".temp\start-url.tmp" del /f /q ".temp\start-url.tmp" >nul 2>nul
  echo [Dove] Failed to start daemon. Check .temp\daemon.log for details.
  pause
  exit /b 1
)

set "DOVE_URL="
set /p DOVE_URL=<".temp\start-url.tmp"
del /f /q ".temp\start-url.tmp" >nul 2>nul
if not defined DOVE_URL set "DOVE_URL=http://127.0.0.1:4789"

echo [Dove] Opening %DOVE_URL% in your default browser...
start "" "%DOVE_URL%"
exit /b 0
