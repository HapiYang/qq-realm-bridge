@echo off
chcp 65001 >nul
cd /d "%~dp0bridge"
if not exist config.json copy config.example.json config.json
start notepad config.json
