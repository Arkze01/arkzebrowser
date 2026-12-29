; Asks on uninstall whether to erase the user's data too. "No" is the default.
!macro customUnInstall
  ; Installing a newer setup also runs the uninstaller (marked as an update), so never ask then
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your saved sites, logins, cookies, cache and extensions?$\r$\n$\r$\nChoose No to keep them in case you reinstall." IDNO keepData
    RMDir /r "$APPDATA\ArkzeBrowser"
    RMDir /r "$APPDATA\Multi-Site Workspace"
    keepData:
  ${endIf}
!macroend
