; Custom NSIS hooks for Stem Rack Windows installer.

!macro customInit
  ; Close Stem Rack if running so files can be replaced.
  nsExec::ExecToLog 'taskkill /F /IM "Stem Rack.exe" /T'
!macroend

!macro customInstall
  ; Plugin installs on first app launch (no admin required in user folders).
!macroend

!macro customUnInstall
  ; Remove Connect VST3 from standard + FL Studio folders.
  nsExec::ExecToLog '"$INSTDIR\resources\uninstall-plugin.bat"'
!macroend
