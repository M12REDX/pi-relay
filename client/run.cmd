@echo off
setlocal
cd /d "%~dp0"
:find
set "NODE="
for %%P in (node.exe) do if not defined NODE set "NODE=%%~$PATH:P"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE for /d %%D in ("%LOCALAPPDATA%\Pi\install\pi-roam\*") do if exist "%%~D\node\bin\node.exe" set "NODE=%%~D\node\bin\node.exe"
if not defined NODE (
  >>"%~dp0stdout.log" echo [%date% %time%] no node.exe found: install Node.js 22+ or keep Pi Roam's bundled node available
  ping -n 30 127.0.0.1 >nul
  goto find
)
:loop
"%NODE%" "%~dp0client.mjs" >>"%~dp0stdout.log" 2>&1
ping -n 6 127.0.0.1 >nul
goto find
