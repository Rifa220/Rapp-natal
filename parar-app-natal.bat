@echo off
title Parar App Natal
echo Encerrando servidor independente App Natal...
schtasks /End /TN "AppNatalServer" >nul 2>&1
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue; foreach ($x in $c) { $p = Get-Process -Id $x.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force } }"
echo App Natal encerrado.
pause
