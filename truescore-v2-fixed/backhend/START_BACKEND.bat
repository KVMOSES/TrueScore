@echo off
echo.
echo  ==========================================
echo    TrueScore v2 - Backend Startup
echo  ==========================================
echo.

:: Check Python
python --version >nul 2>&1
if errorlevel 1 (
    echo  [ERROR] Python not found. Download from https://python.org
    pause
    exit /b
)

echo  [1/2] Installing dependencies...
pip install -r requirements.txt -q

echo  [2/2] Starting TrueScore API server...
echo.
echo  API running at:   http://localhost:8000
echo  Swagger docs at:  http://localhost:8000/docs
echo  Press Ctrl+C to stop
echo.

python server.py
pause
