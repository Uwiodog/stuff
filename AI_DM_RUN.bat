@echo off
:: This command ensures the script runs from the correct folder
cd /d %~dp0

echo.
echo Starting the DND Campaign assistant...
echo.
node index.js

pause