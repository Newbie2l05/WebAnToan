@echo off
echo Dang cai chung chi HTTPS localhost vao Trusted Root...
certutil -user -addstore Root "%~dp0BidaNode\certs\server.cert"
echo.
echo Xong! Hay tat han trinh duyet (Chrome/Edge) roi mo lai https://localhost:5443
pause
