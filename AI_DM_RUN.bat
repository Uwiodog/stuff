@echo off
:: Runs from this folder, whatever folder you start it from.
cd /d %~dp0

echo.
echo Opening the private tunnel to your model in a new window (keep it open).
echo If a tunnel is already open, that window just closes - that's fine.
start "Model tunnel" C:\Windows\System32\OpenSSH\ssh.exe -N runpod-llm

if not exist node_modules (
  echo Installing packages the first time...
  call npm install
)

echo.
echo Starting the DnD campaign assistant: http://127.0.0.1:3000
echo.
start "" cmd /c "timeout /t 3 >nul & start http://127.0.0.1:3000"
node server.js

pause
