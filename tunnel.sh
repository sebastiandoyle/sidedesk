#!/bin/bash
# tunnel.sh — Expose Sidedesk Agent via cloudflared quick tunnel
set -e

PORT="${PORT:-3100}"

echo "Starting cloudflared tunnel for localhost:$PORT..."
echo "A public URL will be printed below. Bookmark it for remote access."
echo ""

cloudflared tunnel --url "http://localhost:$PORT"
