@echo off
setlocal
rem Never look for node in the project opened by Codex.
set "NoDefaultCurrentDirectoryInExePath=1"
cd /d "%SystemRoot%\System32" || exit /b 1
node.exe "%~dp0session-start.mjs"
