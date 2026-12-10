@echo off
title Billiard Club Pro - Node.js
setlocal
cd /d "%~dp0BidaNode"
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"
echo.
echo  ======================================
echo    Billiard Club Pro - Node.js Server
echo  ======================================
echo.
where node >nul 2>&1
if errorlevel 1 (
  echo  [LOI] Khong tim thay Node.js. Vui long cai dat Node.js truoc.
  pause
  goto :eof
)
if not exist "node_modules" (
  echo  Dang cai dat thu vien npm...
  call npm install
)
netstat -ano | findstr ":5289" | findstr "LISTENING" >nul
if not errorlevel 1 (
  echo  Ung dung dang chay san tai http://localhost:5289
  echo  Dang mo trinh duyet...
  start "" http://localhost:5289
  goto :eof
)
echo  Dang khoi dong server Node.js...
echo  Trinh duyet se tu dong mo tai http://localhost:5289
echo.
start "" cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:5289"
node server.js
pause
