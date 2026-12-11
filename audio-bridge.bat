@echo off
rem Meeting Companion - Audio Bridge.
rem Run this once: it sets up the bridge and lets the page start it by itself from then on.
cd /d "%~dp0"
if not exist ".bridge-venv\Scripts\python.exe" (
  echo First run: setting up the audio bridge, one moment...
  python -m venv .bridge-venv || (echo Python not found. Install it from python.org & pause & exit /b 1)
  ".bridge-venv\Scripts\python.exe" -m pip install -q -r bridge\requirements.txt || (pause & exit /b 1)
)
rem Register the mcbridge: link so the page's Start button can launch the bridge (hidden, no window).
reg add "HKCU\Software\Classes\mcbridge" /ve /d "URL:Meeting Companion Audio Bridge" /f >nul
reg add "HKCU\Software\Classes\mcbridge" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\mcbridge\shell\open\command" /ve /d "\"%~dp0.bridge-venv\Scripts\pythonw.exe\" \"%~dp0bridge\audio_bridge.py\"" /f >nul
echo Set up. From now on the Meeting Companion page starts the bridge by itself when you click Start.
echo.
".bridge-venv\Scripts\python.exe" bridge\audio_bridge.py
pause
