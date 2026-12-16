@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -File ".\cloud\owner.ps1" show
pause
