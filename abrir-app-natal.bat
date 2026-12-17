@echo off
title App Natal
cd /d "%~dp0"

netstat -ano | findstr "127.0.0.1:8080 " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 goto already_running

echo Iniciando App Natal em http://127.0.0.1:8080/admin ...
echo A janela do aplicativo sera aberta automaticamente.
echo Mantenha esta janela aberta enquanto usar o painel (Ctrl+C para encerrar).
echo.

start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 2; $u='http://127.0.0.1:8080/admin'; $pf86=[Environment]::GetFolderPath('ProgramFilesX86'); $pf=[Environment]::GetFolderPath('ProgramFiles'); $edge=Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe'; $chrome=Join-Path $pf 'Google\Chrome\Application\chrome.exe'; if (Test-Path $edge) { Start-Process $edge ('--app=' + $u) } elseif (Test-Path $chrome) { Start-Process $chrome ('--app=' + $u) } else { Start-Process $u }"

node server/app.mjs
pause
exit /b 0

:already_running
echo App Natal ja esta rodando em http://127.0.0.1:8080/admin. Abrindo janela...
powershell -NoProfile -Command "$u='http://127.0.0.1:8080/admin'; $pf86=[Environment]::GetFolderPath('ProgramFilesX86'); $pf=[Environment]::GetFolderPath('ProgramFiles'); $edge=Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe'; $chrome=Join-Path $pf 'Google\Chrome\Application\chrome.exe'; if (Test-Path $edge) { Start-Process $edge ('--app=' + $u) } elseif (Test-Path $chrome) { Start-Process $chrome ('--app=' + $u) } else { Start-Process $u }"
exit /b 0
