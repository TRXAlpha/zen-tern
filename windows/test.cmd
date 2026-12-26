@echo off
if not exist "%LOCALAPPDATA%\ZenTern\zen-tern-cli.exe" (echo Run install.cmd first.& pause & exit /b 1)
"%LOCALAPPDATA%\ZenTern\zen-tern-cli.exe" --test "%~dp0zen-tern-test.txt"
pause
