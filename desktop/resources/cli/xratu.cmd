@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\Xratu.exe" "%~dp0..\app.asar\out\desktop\host\xratu-cli.cjs" %*
