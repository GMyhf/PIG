@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$p='%~dp0.poc-cache\live-server.json'; if(Test-Path $p){ $info=Get-Content $p -Raw | ConvertFrom-Json; if($info.serverPid){ taskkill /PID $info.serverPid /T /F | Out-Null; Write-Output ('已停止 PIG 演示服务及子进程 (PID ' + $info.serverPid + ')') } } else { Write-Output '未找到运行中的演示服务记录' }"
timeout /t 3 >nul
