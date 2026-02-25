# Sidedesk Agent v2

Personal AI assistant server with Outlook 2003-themed web UI and iOS app. Combines voice calls (LiveKit WebRTC) with persistent message cards (SQLite) in an email-like interface.

## Quick Start

```bash
cd ~/Developer/tools/sidedesk-agent
./start.sh              # Start on :3100
./start.sh --tunnel     # Start + cloudflared public URL
```

Open `http://localhost:3100` in a browser for the web UI.

## Architecture

- **FastAPI** server on port 3100
- **LiveKit** for WebRTC voice calls (RPC-based communication)
- **SQLite** at `~/.sidedesk/messages.db` for message persistence
- **WebSocket** at `/ws` for real-time push to web clients
- **APNs** for iOS VoIP push notifications

## API Reference

### Status

```bash
# Check server and session status
curl http://localhost:3100/api/status
```

### Messages (Email-like CRUD)

```bash
# List messages (supports filters: status, read, thread_id, limit, offset)
curl http://localhost:3100/messages
curl "http://localhost:3100/messages?status=inbox&read=false"

# Get single message with replies
curl http://localhost:3100/messages/{id}

# Mark message as read
curl -X PATCH http://localhost:3100/messages/{id} \
  -H "Content-Type: application/json" \
  -d '{"read": true}'

# Archive/delete message
curl -X PATCH http://localhost:3100/messages/{id} \
  -H "Content-Type: application/json" \
  -d '{"status": "deleted"}'

# Send a reply
curl -X POST http://localhost:3100/messages \
  -H "Content-Type: application/json" \
  -d '{"text": "Your reply here", "reply_to": "message-id"}'
```

### Desk Cards (Push structured content)

Four card types: `text`, `code`, `table`, `progress`.

```bash
# Push a text card
curl -X POST http://localhost:3100/desk/push \
  -H "Content-Type: application/json" \
  -d '{
    "card": {
      "id": "unique-id",
      "type": "text",
      "title": "Research Summary",
      "data": {"body": "Content here", "style": "default"}
    }
  }'

# Push a code card
curl -X POST http://localhost:3100/desk/push \
  -H "Content-Type: application/json" \
  -d '{
    "card": {
      "id": "code-1",
      "type": "code",
      "title": "server.py",
      "data": {"language": "python", "code": "print(\"hello\")", "highlights": [1]}
    }
  }'

# Push a table card
curl -X POST http://localhost:3100/desk/push \
  -H "Content-Type: application/json" \
  -d '{
    "card": {
      "id": "table-1",
      "type": "table",
      "title": "Task Status",
      "data": {"columns": ["Task", "Status"], "rows": [["Deploy", "Done"], ["Test", "Pending"]]}
    }
  }'

# Push a progress card
curl -X POST http://localhost:3100/desk/push \
  -H "Content-Type: application/json" \
  -d '{
    "card": {
      "id": "progress-1",
      "type": "progress",
      "title": "Build Pipeline",
      "data": {
        "steps": [
          {"label": "Build", "status": "done"},
          {"label": "Test", "status": "active"},
          {"label": "Deploy", "status": "pending"}
        ],
        "percent": 40
      }
    }
  }'

# Update a card
curl -X POST http://localhost:3100/desk/update \
  -H "Content-Type: application/json" \
  -d '{"id": "progress-1", "updates": {"percent": 100}}'

# Clear a card (soft delete)
curl -X POST http://localhost:3100/desk/clear \
  -H "Content-Type: application/json" \
  -d '{"id": "card-id"}'
```

### Voice Calls

```bash
# Start a voice session (skip_push=true for web, false for iOS push)
curl -X POST http://localhost:3100/session/start \
  -H "Content-Type: application/json" \
  -d '{"skip_push": true}'

# Speak and wait for response
curl -X POST http://localhost:3100/session/say-and-listen \
  -H "Content-Type: application/json" \
  -d '{"message": "What would you like me to do?"}'

# Speak without waiting
curl -X POST http://localhost:3100/session/say \
  -H "Content-Type: application/json" \
  -d '{"message": "Task complete."}'

# Listen only
curl -X POST http://localhost:3100/session/listen

# Check session status
curl http://localhost:3100/session/status

# End session
curl -X POST http://localhost:3100/session/end
```

### Text Messages (Push notification based)

```bash
# Send text (fire-and-forget push)
curl -X POST http://localhost:3100/text \
  -H "Content-Type: application/json" \
  -d '{"message": "Task finished."}'

# Send text and wait for reply
curl -X POST http://localhost:3100/text-and-ask \
  -H "Content-Type: application/json" \
  -d '{"message": "Should I proceed?"}'
```

### Threads

```bash
# List conversation threads
curl http://localhost:3100/threads
```

## Text Styles for Cards

- `default` -- standard text
- `callout` -- blue accent, info icon
- `warning` -- orange, warning icon
- `success` -- green, checkmark icon

## WebSocket Events

Connect to `ws://localhost:3100/ws` for real-time updates:

| Event | Data | When |
|-------|------|------|
| `connected` | `{session, unread}` | On WebSocket connect |
| `message.new` | Message object | New card pushed |
| `message.updated` | Message object | Card/message updated |
| `message.deleted` | `{id}` or `{all: true}` | Card cleared |
| `call.started` | Session details | Voice call started |
| `call.ended` | `{success}` | Voice call ended |
| `pong` | `{}` | Response to ping |

## Environment Variables

Required in `.env`:
- `LIVEKIT_URL` -- LiveKit server URL
- `LIVEKIT_API_KEY` -- LiveKit API key
- `LIVEKIT_API_SECRET` -- LiveKit API secret

Optional:
- `PORT` -- Server port (default: 3100)
- `APNS_KEY_ID` -- Apple Push Notification key ID
- `APNS_TEAM_ID` -- Apple Team ID
- `APNS_BUNDLE_ID` -- iOS app bundle ID
- `APNS_KEY_PATH` -- Path to .p8 key file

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
| `start.sh` | Launch script |
