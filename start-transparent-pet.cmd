@echo off
call "%~dp0start-pig-desktop.cmd" -PetOnly %*
exit /b %errorlevel%
