@echo off
chcp 65001 >nul
cd /d "%~dp0bridge"
call npm install --ignore-scripts
pause
