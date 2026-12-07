; Watch-Hub: дополнения к установщику NSIS. electron-builder подключает этот файл через build.nsis.include.
; ВАЖНО: файл хранится в UTF-8 с BOM — без BOM makensis прочитает кириллицу в ANSI-кодировке и сообщения будут «кракозябрами».
;
; Удаление программы и данные пользователя (%APPDATA%\Watch-Hub: база, политики, пользователи и пароли входа, ключ шифрования):
;   * обычное удаление через «Приложения» — вопрос «Удалить также данные?», по умолчанию «Нет»;
;   * обновление и переустановка (старый деинсталлятор запускается с --updated) — данные никогда не удаляются;
;   * тихое удаление /S — данные остаются; тихо удалить и данные: "Uninstall Watch-Hub.exe" /S --delete-app-data
;     (ключ --delete-app-data обрабатывает сам шаблон electron-builder).

!macro customUnInstall
  ${IfNot} ${isUpdated}
  ${AndIfNot} ${Silent}
    ; Electron хранит данные в профиле текущего пользователя даже при установке «для всех»
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    ${If} ${FileExists} "$APPDATA\Watch-Hub\data\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Удалить также данные Watch-Hub?$\r$\n$\r$\nБудут удалены база событий и инцидентов, политики, справочники, пользователи и пароли входа, ключ шифрования:$\r$\n$APPDATA\Watch-Hub$\r$\n$\r$\nЭто необратимо. Если данные понадобятся, нажмите «Нет» и сначала сделайте резервную копию (Администрирование → Резервная копия).$\r$\n$\r$\n«Нет» — данные останутся: после повторной установки всё, включая пароли, будет на месте." /SD IDNO IDNO whKeepData
        RMDir /r "$APPDATA\Watch-Hub"
        ${If} ${FileExists} "$APPDATA\Watch-Hub\data\*.*"
          MessageBox MB_OK|MB_ICONEXCLAMATION "Не все файлы удалось удалить. Закройте Watch-Hub и удалите папку вручную:$\r$\n$APPDATA\Watch-Hub" /SD IDOK
        ${EndIf}
      whKeepData:
    ${EndIf}
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
!macroend
