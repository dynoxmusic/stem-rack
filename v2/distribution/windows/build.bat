@echo off
REM Wrapper for Windows installer build — run from v2\ via: npm run dist:win
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1" %*
if errorlevel 1 exit /b 1
