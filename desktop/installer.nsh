; Electron-builder NSIS hooks. The desktop shell spawns the collector as a
; detached `Lens.exe ... cli.mjs serve` process so it outlives the window; both
; install (upgrade) and uninstall must stop it before files are replaced or
; removed, otherwise the service keeps running and locks the install directory.

!macro stopLensProcesses
  ; Stop only processes owned by this installation (shell + detached serve,
  ; including an LENS_NODE-hosted `cli.mjs serve` whose exe lives elsewhere).
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$self = $$PID; Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$self -and $$_.Name -notlike 'Uninstall*' -and $$_.Name -ne 'powershell.exe' -and (($$_.ExecutablePath -and $$_.ExecutablePath.StartsWith('$INSTDIR\', 'CurrentCultureIgnoreCase')) -or ($$_.CommandLine -and $$_.CommandLine -like '*$INSTDIR*' -and $$_.CommandLine -match 'cli\.mjs\s+serve')) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $0
  ; Fallback if PowerShell or CIM is unavailable.
  nsExec::ExecToLog `taskkill /F /T /IM "${APP_EXECUTABLE_FILENAME}"`
  Pop $0
  Sleep 400
!macroend

!macro customInstall
  !insertmacro stopLensProcesses
!macroend

!macro customUnInstall
  !insertmacro stopLensProcesses
  ; Remove the per-user login item Electron wrote when autostart was enabled.
  nsExec::ExecToLog `reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v lens /f`
  Pop $0
  nsExec::ExecToLog `reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v Lens /f`
  Pop $0
!macroend
