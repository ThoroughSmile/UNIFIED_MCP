@echo off
cd /d "%~dp0.."
node server-http.mjs
echo.
echo MCP server stopped.
pause
