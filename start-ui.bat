@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%~1"=="" (
  echo ??: start-ui.bat ^<??.elys^> [??]
  exit /b 1
)
node web.mjs %1 %2
