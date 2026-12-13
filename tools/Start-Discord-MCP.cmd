@echo off
cd /d "%~dp0.."
if not exist ".env.discord" (
  echo Missing .env.discord. Copy .env.discord.example to .env.discord and configure it.
  pause
  exit /b 1
)
node server-http.mjs
echo.
echo MCP server stopped.
pause
