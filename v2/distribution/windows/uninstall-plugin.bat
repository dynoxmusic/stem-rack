@echo off
setlocal EnableDelayedExpansion
REM Remove Stem Rack Connect VST3 from common install locations (called by NSIS uninstall).

set "PLUGIN=Stem Rack Connect.vst3"
set "LEGACY1=Stem Rack Bridge.vst3"
set "LEGACY2=StemRack Connect.vst3"
set "LEGACY3=StemRack Bridge.vst3"

call :remove "%COMMONPROGRAMFILES%\VST3"
if defined ProgramFiles call :remove "%ProgramFiles%\Common Files\VST3"
if defined LOCALAPPDATA call :remove "%LOCALAPPDATA%\Programs\Common\VST3"
if defined USERPROFILE call :scan "%USERPROFILE%\Documents\Image-Line"
if defined ProgramFiles call :scan "%ProgramFiles%\Image-Line"
if defined ProgramFiles^(x86^) call :scan "%ProgramFiles(x86)%\Image-Line"

exit /b 0

:scan
set "ROOT=%~1"
if not exist "%ROOT%" exit /b 0
for /f "delims=" %%D in ('dir /s /b /ad "%ROOT%\VST3" 2^>nul') do call :remove "%%D"
exit /b 0

:remove
set "DIR=%~1"
if not exist "%DIR%" exit /b 0
for %%N in ("%PLUGIN%" "%LEGACY1%" "%LEGACY2%" "%LEGACY3%") do (
  if exist "%DIR%\%%~N" (
    rmdir /s /q "%DIR%\%%~N" 2>nul
  )
)
exit /b 0
