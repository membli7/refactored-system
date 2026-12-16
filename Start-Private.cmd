@echo off
setlocal
cd /d "%~dp0"
set "PYTHONPATH=%CD%\.deps"
python private_server.py %*
if errorlevel 1 pause
