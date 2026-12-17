@echo off
setlocal
set "OK_NODE_OPTIONS=%NODE_OPTIONS%"
set "NODE_OPTIONS="
set "ELECTRON_RUN_AS_NODE=1"
set "ELECTRON=%~dp0..\..\..\OpenKnowledge-OSS.exe"
set "CLI=%~dp0..\dist\cli.mjs"
if not exist "%ELECTRON%" goto :missing
if not exist "%CLI%" goto :missing
"%ELECTRON%" "%CLI%" %*
endlocal & exit /b %ERRORLEVEL%
:missing
1>&2 echo The OpenKnowledge-OSS installation is incomplete. Rebuild it from source.
1>&2 echo {"error":"ok-bundle-missing","hint":"The OpenKnowledge-OSS installation is incomplete. Rebuild it from source."}
endlocal & exit /b 69
