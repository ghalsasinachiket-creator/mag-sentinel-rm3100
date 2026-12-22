@echo off
title MAG-SENTINEL RM3100 - Offline Tactical Workstation
echo ============================================================================
echo   MAG-SENTINEL RM3100 — 100%% OFFLINE TACTICAL MAGNETOMETER WORKSTATION
echo ============================================================================
echo.
echo Opening http://127.0.0.1:8080 in Chrome / Edge ...
echo Keep this terminal window OPEN while using the app. Press Ctrl+C to stop.
echo.

:: Prefer Chrome or Edge explicitly (required for offline Web Serial USB support)
where chrome >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    start "" chrome "http://127.0.0.1:8080"
) else (
    start "" msedge "http://127.0.0.1:8080" 2>nul || start "" "http://127.0.0.1:8080"
)

:: Try Python first; if not installed on this PC, fall back to built-in PowerShell server!
where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    cd /d "%~dp0app"
    python -m http.server 8080 --bind 127.0.0.1
    goto :eof
)

where py >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    cd /d "%~dp0app"
    py -m http.server 8080 --bind 127.0.0.1
    goto :eof
)

echo [INFO] Python not found on this PC — using built-in Windows PowerShell server...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server_fallback.ps1" -Port 8080
pause
