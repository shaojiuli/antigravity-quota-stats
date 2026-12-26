@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 18+ is required. Please install Node.js first.
  pause
  exit /b 1
)
node setup.cjs
echo.
echo [DONE] Please reopen or reload Antigravity if the sidecar does not appear immediately.
pause
