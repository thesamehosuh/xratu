@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
if exist "%LOCALAPPDATA%\Xratu\cli\launcher.cjs" (
  "%~dp0..\..\Xratu.exe" "%LOCALAPPDATA%\Xratu\cli\launcher.cjs" %*
  exit /b
)
"%~dp0..\..\Xratu.exe" "%~dp0..\app.asar\out\desktop\host\xratu-cli.cjs" %*
