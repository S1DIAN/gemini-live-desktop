; Single-file fallback for GNU builds that require WebView2Loader.dll.
Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
SetCompressor /SOLID lzma
Name "Gemini Live Desktop"
Icon "..\src-tauri\icons\icon.ico"
OutFile "..\artifacts\Gemini-Live-Desktop-Windows-x64.exe"
VIProductVersion "0.2.0.0"
VIAddVersionKey "ProductName" "Gemini Live Desktop"
VIAddVersionKey "FileDescription" "Gemini Live Desktop portable launcher"
VIAddVersionKey "FileVersion" "0.2.0"
VIAddVersionKey "LegalCopyright" "Gemini Live Desktop contributors"
Section
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "..\artifacts\Gemini Live Desktop\Gemini Live Desktop.exe"
  File "..\artifacts\Gemini Live Desktop\WebView2Loader.dll"
  ClearErrors
  ExecWait '"$PLUGINSDIR\Gemini Live Desktop.exe"' $0
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "Could not start Gemini Live Desktop."
    Quit
  SetErrorLevel $0
SectionEnd
