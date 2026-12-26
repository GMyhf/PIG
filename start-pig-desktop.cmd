@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start-pig-desktop.ps1" %*
exit /b %errorlevel%
