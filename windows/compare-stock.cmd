@echo off
rem Plain Zen against Zen (Tern). Same Zen, same add-ons, clean test profiles.
rem Three setups, two rounds, about 20 minutes. Zen opens and closes by itself.
rem Results: folder "results". Your own tabs and profile are not used.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 > install-log.txt 2>&1
if errorlevel 1 (type install-log.txt & timeout /t 15 & exit /b 1)
if not exist results mkdir results
del /q results\*.json results\*.csv 2>nul
set TERN_TEST_QUICK=1
set TERN_TEST_WARM=1
echo Preparing two clean test profiles (add-ons).
call :one stock warmup
call :one tern warmup
set TERN_TEST_WARM=
for %%r in (1 2) do (
  call :one stock %%r
  call :one full-youtube %%r
  call :one tern %%r
)
rmdir /s /q "%LOCALAPPDATA%\ZenTern\test-stock" "%LOCALAPPDATA%\ZenTern\test-tern"
echo done > results\finished.txt
echo Done. Results are in the folder "results".
timeout /t 10
exit /b 0

:one
echo %time:~0,5%  %1, round %2
set TERN_TEST_MODE=%1
set TERN_PROFILE=%LOCALAPPDATA%\ZenTern\test-tern
if "%1"=="stock" set TERN_PROFILE=%LOCALAPPDATA%\ZenTern\test-stock
start "" /wait "%LOCALAPPDATA%\ZenTern\zen-tern.exe" --selftest "%~dp0results\%1-%2.json"
exit /b 0
