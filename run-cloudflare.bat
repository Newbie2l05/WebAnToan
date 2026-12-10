@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title 99 Billiard Club - Cloudflare HTTPS Tunnel

echo ========================================================
echo   KHOI DONG 99 BILLIARD CLUB + CLOUDFLARE HTTPS TUNNEL
echo ========================================================

echo [1/3] Dang don tien trinh cu tren cong 5289 va cloudflared...
taskkill /F /IM cloudflared.exe >nul 2>nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":5289 " ^| findstr "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>nul
)

echo [2/3] Dang khoi dong BidaNode server (http://127.0.0.1:5289)...
set "APP_DIR=%~dp0BidaNode"
start "BidaNode Server (Port 5289)" /D "%APP_DIR%" cmd /k "set ENABLE_HTTPS=false&& set HTTPS_REDIRECT=false&& set TRUST_PROXY=1&& node server.js"

echo Dang cho server san sang tren cong 5289...
set /a WAIT_COUNT=0
:WAIT_PORT
netstat -ano | findstr ":5289 " | findstr "LISTENING" >nul 2>nul
if %errorlevel%==0 goto PORT_READY
set /a WAIT_COUNT+=1
if %WAIT_COUNT% GEQ 15 (
    echo [CANH BAO] Server khoi dong lau hon du kien. Kiem tra cua so BidaNode Server xem co loi gi khong!
    goto PORT_READY
)
timeout /t 1 /nobreak >nul
goto WAIT_PORT

:PORT_READY
echo Server da san sang!
echo.
echo [3/3] Dang mo Cloudflare Tunnel (HTTP/2 - on dinh cao)...
echo Luu y: GIU CA 2 CUA SO NAY MO trong suot qua trinh su dung!
echo Copy link https://xxxx.trycloudflare.com ben duoi de mo trinh duyet:
echo.

set "CF_BIN="
where cloudflared >nul 2>nul && set "CF_BIN=cloudflared"
if not defined CF_BIN if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CF_BIN=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
if not defined CF_BIN if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CF_BIN=%ProgramFiles%\cloudflared\cloudflared.exe"

if not defined CF_BIN (
    echo [LOI] Khong tim thay cloudflared.exe!
    echo Hay cai lai bang lenh: winget install --id Cloudflare.cloudflared
    pause
    exit /b 1
)

"%CF_BIN%" tunnel --protocol http2 --url http://127.0.0.1:5289

echo.
echo [THONG BAO] Cloudflare Tunnel da dung.
pause
