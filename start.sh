#!/bin/bash
# start.sh — Launch Sidedesk Agent
set -e

cd "$(dirname "$0")"

# Load environment
if [ -f .env ]; then
    set -a
    source .env
    set +a
fi

PORT="${PORT:-3100}"

# Activate virtual environment
if [ -d .venv ]; then
    source .venv/bin/activate
fi

echo "Starting Sidedesk Agent on port $PORT..."
exec python3 server.py
