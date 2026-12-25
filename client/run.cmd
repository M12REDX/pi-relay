@echo off
setlocal
set "NODE=node"
where node >nul 2>nul || for /d %%d in ("%LOCALAPPDATA%\Pi\install\pi-roam\*") do set "NODE=%%d\node\bin\node.exe"
:loop
"%NODE%" "%~dp0client.mjs" >> "%~dp0stdout.log" 2>&1
ping -n 6 127.0.0.1 >nul
goto loop
