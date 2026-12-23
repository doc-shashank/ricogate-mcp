@echo off
cd /d "%~dp0"
node ricogate-mcp.js --headless %*
