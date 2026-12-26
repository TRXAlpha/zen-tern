@echo off
rem Tests Zen (Tern) on the NVIDIA chip, then on the Intel chip. About 6 minutes.
rem Zen opens and closes by itself, twice. Results: test-default.json, test-intel.json
cd /d "%~dp0"
set KEY=HKCU\Software\Microsoft\DirectX\UserGpuPreferences
set EXE=%LOCALAPPDATA%\ZenTern\app\zen.exe
set TERN_TEST_QUICK=1
del test-default.json test-intel.json 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 > install-log.txt 2>&1
if errorlevel 1 (type install-log.txt & timeout /t 15 & exit /b 1)
echo Test 1 of 2: normal. Keep the Zen window visible.
start "" /wait "%LOCALAPPDATA%\ZenTern\zen-tern.exe" --selftest "%~dp0test-default.json"
echo Test 2 of 2: Intel chip. Keep the Zen window visible.
reg add "%KEY%" /v "%EXE%" /t REG_SZ /d "GpuPreference=1;" /f >nul
start "" /wait "%LOCALAPPDATA%\ZenTern\zen-tern.exe" --selftest "%~dp0test-intel.json"
rem Put the Windows graphics choice for this copy of Zen back to normal.
reg delete "%KEY%" /v "%EXE%" /f >nul
echo Done.
timeout /t 10
