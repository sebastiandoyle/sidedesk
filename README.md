# Sidedesk

**Your AI assistant lives in Outlook 2003.**

Sidedesk is an AI assistant inbox with a retro Outlook 2003 UI. Your AI agents send you emails, make voice calls, and push structured content — tables, code blocks, progress bars — all rendered in pixel-perfect Windows XP styling.

> [Live demo site](https://sidedesk-marketing.vercel.app) — see the full experience

![Sidedesk Inbox](https://sidedesk-marketing.vercel.app/assets/og-card.png)

## Why?

Modern AI chat interfaces all look the same — flat, minimal, forgettable. Sidedesk takes the opposite approach: a familiar email inbox from 2003, complete with 3D borders, gradient title bars, and that unmistakable Outlook folder tree.

It's not just aesthetic nostalgia. The email metaphor actually works better for AI assistants:

- **Messages persist** — browse old results anytime, even when your agent isn't running
- **Threading** — conversations group naturally into threads
- **Rich content** — tables, code, progress bars render as structured cards, not walls of text
- **Voice calls** — your AI can literally call you via WebRTC

## Features

- **Outlook 2003 Web UI** — 3-column inbox layout with navigation tree, message list, and reading pane
- **Voice Calls** — WebRTC voice via LiveKit, with say/listen/say-and-listen patterns
- **Structured Cards** — text, code, table, and progress card types with XP-era styling
- **Real-time Push** — WebSocket for web, RPC for iOS, APNs for push notifications
- **SQLite Persistence** — messages survive restarts, searchable and filterable
- **File Attachments** — upload and attach files to messages
- **Threading** — messages grouped into conversation threads
- **iOS App** — companion app with native LiveKit voice and push notifications
- **Remote Access** — cloudflared tunnel for access from anywhere

## Tech Stack

- **Backend**: Python, FastAPI, Uvicorn
- **Voice**: LiveKit WebRTC (rooms, RPC, tokens)
- **Database**: SQLite
- **Frontend**: Vanilla HTML, CSS, JavaScript (zero framework dependencies)
- **Push**: Apple Push Notification service (APNs) for iOS
- **Tunnel**: Cloudflared for remote access

## Quick Start

```bash
# Clone
git clone https://github.com/sebastiandoyle/sidedesk.git
cd sidedesk

# Set up Python environment
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Configure
cp .env.example .env
# Edit .env with your LiveKit credentials (get free at https://livekit.io)

# Run
./start.sh
```

Open `http://localhost:3100` — you'll see the Outlook 2003 inbox.

## API

Sidedesk exposes a REST API so your AI agents can send messages, make calls, and push content.

### Push a message to the inbox

```bash
curl -X POST http://localhost:3100/desk/push \
  -H "Content-Type: application/json" \
  -d '{
    "card": {
      "id": "report-1",
      "type": "text",
      "title": "Daily Summary",
      "data": {
        "sections": [
          {"type": "text", "content": "Here is your daily report:"},
          {"type": "table", "columns": ["Metric", "Value"], "rows": [["Users", "1,234"], ["Revenue", "$5,678"]]},
          {"type": "text", "content": "All systems nominal."}
        ]
      }
    }
  }'
```

### Start a voice call

```bash
curl -X POST http://localhost:3100/session/start
curl -X POST http://localhost:3100/session/say-and-listen \
  -H "Content-Type: application/json" \
  -d '{"message": "Hey, your deploy just finished. Want me to run the tests?"}'
```

### Send a text notification

```bash
curl -X POST http://localhost:3100/text \
  -H "Content-Type: application/json" \
  -d '{"message": "Build complete — all 47 tests passing"}'
```

### Full endpoint reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/` | GET | Web UI |
| `/api/status` | GET | Server status |
| `/messages` | GET | List messages (filter by status/read/thread) |
| `/messages/{id}` | GET | Get message with replies |
| `/messages/{id}` | PATCH | Mark read, archive, delete |
| `/messages` | POST | Send reply |
| `/desk/push` | POST | Push a card (text/code/table/progress) |
| `/desk/update` | POST | Update an existing card |
| `/desk/clear` | POST | Delete a card |
| `/session/start` | POST | Start voice call |
| `/session/say-and-listen` | POST | Speak and wait for response |
| `/session/say` | POST | Speak without waiting |
| `/session/end` | POST | End voice call |
| `/text` | POST | Send push notification |
| `/text-and-ask` | POST | Send notification and wait for reply |
| `/ws` | WS | Real-time WebSocket events |

## Architecture

```
Browser / iOS App
      |
      v
  FastAPI (:3100)
  ├── REST API (messages, cards, voice)
  ├── WebSocket (real-time push)
  └── LiveKit (WebRTC voice rooms)
      |
      v
  SQLite (~/.sidedesk/messages.db)
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LIVEKIT_URL` | Yes | LiveKit server URL |
| `LIVEKIT_API_KEY` | Yes | LiveKit API key |
| `LIVEKIT_API_SECRET` | Yes | LiveKit API secret |
| `PORT` | No | Server port (default: 3100) |
| `APNS_KEY_ID` | No | APNs auth key ID (iOS push) |
| `APNS_TEAM_ID` | No | Apple Developer Team ID |
| `APNS_KEY_PATH` | No | Path to .p8 APNs key |
| `APNS_BUNDLE_ID` | No | iOS app bundle ID |

## Use Cases

- **AI coding assistants** that report build results, test failures, deploy status
- **Research agents** that push findings as formatted tables and reports
- **Monitoring bots** that alert you via voice call when something breaks
- **Personal assistants** that manage your inbox like a real secretary

## License

MIT — see [LICENSE](LICENSE) for details.
