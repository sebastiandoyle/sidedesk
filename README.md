# Sidedesk Agent v2

Outlook 2003-themed AI assistant with voice calls and persistent messages. Combines a web UI (desktop) and iOS app (mobile) with LiveKit WebRTC voice and SQLite persistence.

## Quick Start

```bash
# Create virtual environment
python3 -m venv .venv
source .venv/bin/activate

# Install dependencies
pip install -r requirements.txt
pip install "httpx[http2]"   # required for APNs VoIP push

# Configure environment
cp .env.example .env
# Edit .env with your LiveKit and APNs credentials

# Run
./start.sh              # Start on :3100
./start.sh --tunnel     # Start + cloudflared public URL
```

Open `http://localhost:3100` in a browser for the Outlook 2003 web UI.

## Features

- **Web UI** -- Outlook 2003-themed 3-column inbox (nav/messages/reading pane)
- **Voice calls** -- Browser mic via LiveKit JS SDK, iOS via native LiveKit
- **Persistent messages** -- SQLite storage, survives restarts
- **Real-time push** -- WebSocket for web, RPC for iOS, APNs for push
- **4 card types** -- Text, code, table, progress with XP styling
- **Threading** -- Messages grouped into conversation threads
- **Remote access** -- cloudflared tunnel for anywhere access

## API

See `CLAUDE.md` for full API reference with curl examples.

### Key Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /` | Web UI |
| `GET /api/status` | Server status + unread count |
| `GET /messages` | List messages (filter by status/read/thread) |
| `PATCH /messages/{id}` | Mark read, archive, delete |
| `POST /messages` | Send reply |
| `POST /desk/push` | Push card (text/code/table/progress) |
| `POST /desk/update` | Update existing card |
| `POST /session/start` | Start voice call |
| `POST /session/say-and-listen` | Speak + wait for response |
| `POST /session/end` | End voice call |
| `WS /ws` | Real-time WebSocket events |

## Architecture

```
Browser / iOS App
      |
      v
  FastAPI (:3100)
  |    |    |
  v    v    v
SQLite  LiveKit  APNs
(msgs)  (voice)  (push)
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LIVEKIT_URL` | Yes | LiveKit server URL |
| `LIVEKIT_API_KEY` | Yes | LiveKit API key |
| `LIVEKIT_API_SECRET` | Yes | LiveKit API secret |
| `PORT` | No | Server port (default: 3100) |
| `APNS_KEY_ID` | No | APNs auth key ID |
| `APNS_TEAM_ID` | No | Apple Developer Team ID |
| `APNS_KEY_PATH` | No | Path to .p8 APNs auth key |
| `APNS_BUNDLE_ID` | No | iOS app bundle ID |

## Key Files

| File | Purpose |
|------|---------|
| `server.py` | FastAPI server, REST API, WebSocket |
| `bridge.py` | LiveKit room management, RPC handlers |
| `desk.py` | DeskCard model and in-memory state |
| `storage.py` | SQLite persistence layer |
| `notifications.py` | APNs push notifications |
| `web/` | Outlook 2003 web app (HTML/CSS/JS) |
| `tunnel.sh` | Cloudflared quick tunnel |
