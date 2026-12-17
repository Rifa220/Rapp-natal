@echo off
title App Natal
powershell -NoProfile -Command "$u='https://rapp-natal.onrender.com/admin'; $pf86=[Environment]::GetFolderPath('ProgramFilesX86'); $pf=[Environment]::GetFolderPath('ProgramFiles'); $edge=Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe'; $chrome=Join-Path $pf 'Google\Chrome\Application\chrome.exe'; if (Test-Path $edge) { Start-Process $edge ('--app=' + $u) } elseif (Test-Path $chrome) { Start-Process $chrome ('--app=' + $u) } else { Start-Process $u }"
exit /b 0
