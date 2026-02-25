#!/bin/bash
# start.sh — Launch Sidedesk Agent v2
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

# --tunnel flag starts cloudflared in background
if [ "$1" = "--tunnel" ]; then
    echo "Starting cloudflared tunnel..."
    cloudflared tunnel --url "http://localhost:$PORT" &
    TUNNEL_PID=$!
    trap "kill $TUNNEL_PID 2>/dev/null" EXIT
    sleep 2
fi

echo "Starting Sidedesk Agent v2 on port $PORT..."
echo "Web UI: http://localhost:$PORT"
exec python3 server.py
