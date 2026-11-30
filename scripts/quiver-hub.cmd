@echo off
rem Quiver Hub launcher wrapper (Windows): the target of the Start Menu and
rem Desktop shortcuts created by `pnpm app:install`. Windows counterpart of
rem scripts/quiver-hub.
rem
rem   quiver-hub.cmd start [port]   boot the server and open the browser (default)
rem   quiver-hub.cmd stop  [port]   stop the running Hub
rem
rem Finds Node 22+ at click time (PATH, nvm-windows, the default install dir),
rem so upgrading Node never breaks the shortcut.
setlocal EnableExtensions
set "HERE=%~dp0"
set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=start"
if not "%~2"=="" set "QUIVER_PORT=%~2"

set "NODE="
for %%N in (node.exe) do if not "%%~$PATH:N"=="" set "NODE=%%~$PATH:N"
if not defined NODE if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "NODE=%NVM_SYMLINK%\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE goto :nonode

"%NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto :oldnode

for %%D in ("%NODE%") do set "PATH=%%~dpD;%HERE%..\node_modules\.bin;%PATH%"

if /i "%ACTION%"=="start" goto :start
if /i "%ACTION%"=="stop" goto :stop
echo usage: quiver-hub.cmd [start^|stop] [port] 1>&2
exit /b 2

:start
"%NODE%" "%HERE%launch.mjs"
exit /b %ERRORLEVEL%

:stop
"%NODE%" "%HERE%stop.mjs"
exit /b %ERRORLEVEL%

:nonode
call :popup "Quiver Hub needs Node.js 22 or newer, and none was found. Install it from https://nodejs.org (LTS), then try again."
exit /b 1

:oldnode
call :popup "Quiver Hub needs Node.js 22 or newer; the Node.js found is older. Install the current LTS from https://nodejs.org, then try again."
exit /b 1

:popup
echo %~1 1>&2
set "QH_MSG=%~1"
powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$null = (New-Object -ComObject WScript.Shell).Popup($env:QH_MSG, 0, 'Quiver Hub', 16)"
exit /b 0
