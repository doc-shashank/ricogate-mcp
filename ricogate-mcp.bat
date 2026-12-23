@echo off
cd /d "%~dp0"
node ricogate-mcp.js %*
if errorlevel 1 pause
