@echo off
title Smart Display (test run)
cd /d "%~dp0"
where py >nul 2>nul
if errorlevel 1 (
    echo Python isn't installed. Install it from https://www.python.org/downloads/
    echo ^(tick "Add python.exe to PATH"^) or run:  winget install Python.Python.3.12
    pause
    exit /b 1
)
if not exist ".venv\Scripts\python.exe" (
    echo First run: setting things up, this takes a few minutes...
    py -3 -m venv .venv
)
".venv\Scripts\python.exe" -m pip install --upgrade --quiet -r requirements.txt
if errorlevel 1 (
    echo Couldn't install the required packages. Check your internet connection.
    pause
    exit /b 1
)
start "" http://localhost:8765/
".venv\Scripts\python.exe" -m server.app
pause
