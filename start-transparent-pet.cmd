@echo off
chcp 65001 >nul
powershell.exe -NoProfile -Command "$existing = Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like '*desktop-pet-minimal.py*' -or $_.CommandLine -like '*desktop-pet-layered.py*') -and $_.Name -like 'python*' }; if ($existing) { Write-Output '透明猪球已经在运行中'; } else { Start-Process -FilePath 'D:\Codenaconda\python.exe' -ArgumentList '"%~dp0scripts\windows\desktop-pet-minimal.py"','--backend','http://127.0.0.1:17890' -WindowStyle Hidden; Write-Output '已启动极简透明猪球（双击说话、右键圆环、审批自动弹出）' }"
timeout /t 2 >nul
