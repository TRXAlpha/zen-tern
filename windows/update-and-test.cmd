@echo off
rem Updates Zen (Tern), then runs the self-test. Results: selftest.json
if exist "%~dp0selftest.json" del "%~dp0selftest.json"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" > "%~dp0install-log.txt" 2>&1
if errorlevel 1 (type "%~dp0install-log.txt" & timeout /t 15 & exit /b 1)
start "" "%LOCALAPPDATA%\ZenTern\zen-tern.exe" --selftest "%~dp0selftest.json"
