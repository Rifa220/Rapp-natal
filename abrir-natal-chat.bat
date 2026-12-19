@echo off
cd /d "%~dp0"
start "" /B node server/chat-server.mjs
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8090/"
