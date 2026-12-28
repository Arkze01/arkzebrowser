@echo off
cd /d "%~dp0"

tasklist /FI "IMAGENAME eq electron.exe" 2>NUL | find /I "electron.exe" >NUL
if errorlevel 1 goto LAUNCH

tasklist /V /FI "IMAGENAME eq electron.exe" 2>NUL | find /I "Multi-Site Workspace" >NUL
if not errorlevel 1 goto LAUNCH

taskkill /F /IM electron.exe /T >nul 2>&1
timeout /t 1 /nobreak >nul

:LAUNCH
if exist "node_modules\electron\dist\electron.exe" (
    start "" "node_modules\electron\dist\electron.exe" .
) else (
    start "" /B cmd /c npx.cmd electron .
)
exit
