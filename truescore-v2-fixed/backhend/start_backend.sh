#!/bin/bash
echo ""
echo "  =========================================="
echo "    TrueScore v2 - Backend Startup"
echo "  =========================================="
echo ""
echo "  [1/2] Installing dependencies..."
pip install -r requirements.txt -q
echo ""
echo "  [2/2] Starting TrueScore API server..."
echo ""
echo "  API running at:   http://localhost:8000"
echo "  Swagger docs at:  http://localhost:8000/docs"
echo "  Press Ctrl+C to stop"
echo ""
python server.py
