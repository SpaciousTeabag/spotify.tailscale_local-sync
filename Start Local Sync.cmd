@echo off
rem Start the Tailscale Local Sync helper daemon.
rem   (no arguments)  opens the control panel in your browser
rem   --background    no window, logs to .cache\daemon.log (used by autostart)
setlocal
cd /d "%~dp0"

set "NODE_CMD="
if exist "runtime\node.exe" set "NODE_CMD=runtime\node.exe"
if not defined NODE_CMD (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_CMD=node"
)
if not defined NODE_CMD if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_CMD=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_CMD if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_CMD=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_CMD if exist "%APPDATA%\dsh-desktop\harness\.desktop-bin\node.cmd" set "NODE_CMD=%APPDATA%\dsh-desktop\harness\.desktop-bin\node.cmd"

if not defined NODE_CMD goto nonode

if not exist "node_modules\ws\package.json" goto nodeps
if not exist "node_modules\music-metadata\package.json" goto nodeps

if /i "%~1"=="--background" goto background

echo Starting Tailscale Local Sync...
echo The control panel opens in your browser; its address is printed below.
echo Press Ctrl+C in this window to stop.
echo.
"%NODE_CMD%" daemon\index.js --open %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
  echo.
  echo The daemon stopped with exit code %CODE%.
  pause
)
exit /b %CODE%

:background
if not exist ".cache" mkdir ".cache"
"%NODE_CMD%" daemon\index.js >> ".cache\daemon.log" 2>&1
exit /b %ERRORLEVEL%

:nodeps
echo.
echo Dependencies are missing (node_modules). Run this once in this folder:
echo     npm install
echo or, if you have pnpm:
echo     pnpm install
echo.
pause
exit /b 1

:nonode
echo.
echo Node.js 20+ was not found on this PC.
echo.
echo   This portable copy should include runtime\node.exe.
echo   If it is missing, install Node LTS from https://nodejs.org/en/download
echo   or run:  winget install --id OpenJS.NodeJS.LTS -e
echo.
start "" https://nodejs.org/en/download
pause
exit /b 1
