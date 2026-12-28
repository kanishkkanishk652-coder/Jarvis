; J.A.R.V.I.S. Command Center — Stage 7.3 NSIS Installer Hooks
; Goals:
;   1. Preserve ALL user data (%LOCALAPPDATA%\JarvisCommandCenter\data, device_vault, config)
;      across upgrades and default uninstalls.
;   2. Never overwrite an existing jarvis_skills.db or DPAPI device credential vault.
;   3. Require explicit user confirmation (default = NO / Keep Data) before deleting user data.
;   4. Never weaken Windows security or silently disable firewall/Defender/SmartScreen.

!macro NSIS_HOOK_PREINSTALL
  ; Record previous version marker if an existing install is detected (non-destructive).
  IfFileExists "$LOCALAPPDATA\JarvisCommandCenter\installed_version.txt" 0 +2
    CopyFiles /SILENT "$LOCALAPPDATA\JarvisCommandCenter\installed_version.txt" "$LOCALAPPDATA\JarvisCommandCenter\previous_version.txt"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Ensure user-scoped directories exist without touching existing files or DBs.
  CreateDirectory "$LOCALAPPDATA\JarvisCommandCenter"
  CreateDirectory "$LOCALAPPDATA\JarvisCommandCenter\data"
  CreateDirectory "$LOCALAPPDATA\JarvisCommandCenter\logs"

  ; Write non-sensitive version marker for upgrade compatibility & rollback notes.
  FileOpen $0 "$LOCALAPPDATA\JarvisCommandCenter\installed_version.txt" w
  FileWrite $0 "${VERSION}"
  FileClose $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Never prompt or delete user data during an in-place upgrade ($UpdateMode == 1).
  ${If} $UpdateMode <> 1
    IfSilent jarvis_keep_user_data
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
        "Do you also want to delete your saved J.A.R.V.I.S. skills, local settings, and paired device credentials?$\r$\n$\r$\nChoose No (recommended) to keep your data for future reinstalls or upgrades." \
        IDYES jarvis_delete_user_data IDNO jarvis_keep_user_data

    jarvis_delete_user_data:
      RMDir /r "$LOCALAPPDATA\JarvisCommandCenter\device_vault"
      RMDir /r "$LOCALAPPDATA\JarvisCommandCenter\data"
      RMDir /r "$LOCALAPPDATA\JarvisCommandCenter\logs"
      Delete "$LOCALAPPDATA\JarvisCommandCenter\installed_version.txt"
      Delete "$LOCALAPPDATA\JarvisCommandCenter\previous_version.txt"
      RMDir "$LOCALAPPDATA\JarvisCommandCenter"
      Goto jarvis_uninstall_done

    jarvis_keep_user_data:
      ; User data intentionally preserved by default.
    jarvis_uninstall_done:
  ${EndIf}
!macroend
