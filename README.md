# sidedesk-agent

Python bridge server that connects Claude Code (or any AI agent) to the Sidedesk iOS app via LiveKit. Provides HTTP endpoints for voice, desk cards, and notifications.

## Features

- **Voice** — `say-and-listen`, `say`, `listen` via LiveKit RPC to iOS
- **Desk cards** — Push structured cards (status, approval, info) to the app
- **Incoming calls** — Send VoIP push to wake the iOS app and show CallKit call screen
- **Text notifications** — Send push notifications, optionally wait for typed reply

## Setup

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
python server.py
# or
./start.sh
```

## API Endpoints

### Session

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/session/start` | Create LiveKit room, send VoIP push. Pass `{"skip_push": true}` to skip push |
| `POST` | `/session/end` | Disconnect and clean up |
| `GET` | `/session/status` | Check if session is active |

### Voice

| Method | Endpoint | Body | Description |
|--------|----------|------|-------------|
| `POST` | `/session/say-and-listen` | `{"message": "..."}` | Speak and wait for response |
| `POST` | `/session/say` | `{"message": "..."}` | Speak without waiting |
| `POST` | `/session/listen` | `{}` | Listen for speech |

### Desk Cards

| Method | Endpoint | Body | Description |
|--------|----------|------|-------------|
| `POST` | `/desk/push` | DeskCard JSON | Push a card |
| `POST` | `/desk/update` | `{"id": "...", ...}` | Update a card |
| `POST` | `/desk/clear` | `{"id": "..."}` or `{}` | Clear one or all cards |
| `GET` | `/desk/cards` | | List current cards |

### Device

| Method | Endpoint | Body | Description |
|--------|----------|------|-------------|
| `POST` | `/register-device` | `{"device_token": "..."}` | Register APNs device token |

## Environment Variables

| Variable | Description |
|----------|-------------|
| `LIVEKIT_URL` | LiveKit Cloud WebSocket URL |
| `LIVEKIT_API_KEY` | LiveKit API key |
| `LIVEKIT_API_SECRET` | LiveKit API secret |
| `APNS_KEY_ID` | APNs auth key ID |
| `APNS_TEAM_ID` | Apple Developer Team ID |
| `APNS_KEY_PATH` | Path to `.p8` APNs auth key |
| `APNS_BUNDLE_ID` | iOS app bundle ID |
| `APNS_USE_SANDBOX` | `true` for development, `false` for production |
| `PORT` | Server port (default: 3100) |

## Key Files

| File | Purpose |
|------|---------|
| `server.py` | FastAPI HTTP server |
| `bridge.py` | LiveKit room management, RPC, session lifecycle |
| `desk.py` | Desk card data model and state |
| `notifications.py` | APNs push (VoIP + regular) with JWT auth |
