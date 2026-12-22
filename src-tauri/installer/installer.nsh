; Use the stock checkbox or TruongLauncher's /DELETEAPPDATA. Updates skip cleanup.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ClearErrors
    ${GetOptions} $CMDLINE "/DELETEAPPDATA" $R0
    ${IfNot} ${Errors}
      StrCpy $DeleteAppDataCheckboxState 1
    ${EndIf}
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ${If} $DeleteAppDataCheckboxState = 1
        nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup --delete-data'
      ${Else}
        nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup'
      ${EndIf}
      Pop $R0
    ${EndIf}
    ; Keep Tauri's install-location and language cleanup separate from its
    ; recursive deletion of both application identifier folders.
    ${If} $DeleteAppDataCheckboxState = 1
      DeleteRegValue SHCTX "${MANUPRODUCTKEY}" ""
      DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
      DeleteRegKey /ifempty SHCTX "${MANUPRODUCTKEY}"
      DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    ${EndIf}
    ; Older releases store downloaded movies in the identifier folder. Suppress
    ; the stock recursive removal. The app removes only its own entries above.
    StrCpy $DeleteAppDataCheckboxState 0
  ${EndIf}
!macroend

; Tauri removes the login item's Run value; Task Manager's startup entry for
; it would otherwise stay behind.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ${EndIf}
!macroend
