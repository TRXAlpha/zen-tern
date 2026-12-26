@echo off
rem Downloads a 1 GB test file four times: 1 connection against up to 6.
rem Zen opens and closes by itself. The files are deleted. Uses 4 GB of traffic.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 > install-log.txt 2>&1
if errorlevel 1 (type install-log.txt & timeout /t 15 & exit /b 1)
del test-downloads.json 2>nul
set TERN_TEST_DOWNLOADS=1
set TERN_PROFILE=%LOCALAPPDATA%\ZenTern\test-tern
echo Testing. This takes about 3 minutes.
start "" /wait "%LOCALAPPDATA%\ZenTern\zen-tern.exe" --selftest "%~dp0test-downloads.json"
rmdir /s /q "%LOCALAPPDATA%\ZenTern\test-tern"
echo Done.
timeout /t 5
