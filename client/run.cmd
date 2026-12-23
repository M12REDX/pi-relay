@echo off
cd /d "%~dp0"
:loop
node "%~dp0client.mjs" >> "%~dp0stdout.log" 2>&1
ping -n 6 127.0.0.1 >nul
goto loop
