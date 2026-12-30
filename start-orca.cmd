@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Orca] Node.js 24+ was not found on PATH.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [Orca] Dependencies are missing. Run "pnpm install" first.
  pause
  exit /b 1
)

if not exist ".temp" mkdir ".temp"

echo [Orca] Starting local daemon...
node src\cli.ts start >".temp\start-url.tmp"
if errorlevel 1 (
  if exist ".temp\start-url.tmp" del /f /q ".temp\start-url.tmp" >nul 2>nul
  echo [Orca] Failed to start daemon. Check .temp\daemon.log for details.
  pause
  exit /b 1
)

set "ORCA_URL="
set /p ORCA_URL=<".temp\start-url.tmp"
del /f /q ".temp\start-url.tmp" >nul 2>nul
if not defined ORCA_URL set "ORCA_URL=http://127.0.0.1:4789"

echo [Orca] Opening %ORCA_URL% in your default browser...
start "" "%ORCA_URL%"
exit /b 0
