@echo off
chcp 65001 >nul
powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like '*desktop-pet-minimal.py*' -or $_.CommandLine -like '*desktop-pet-layered.py*') -and $_.Name -like 'python*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ('已关闭透明猪球 PID ' + $_.ProcessId) }"
timeout /t 2 >nul
