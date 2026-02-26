"""Sidedesk Agent v2 — FastAPI server on :3100.

Serves the web UI, REST API, and WebSocket for real-time updates.
Backed by LiveKit WebRTC for voice, SQLite for message persistence.
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

from fastapi import FastAPI, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect, Query
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from bridge import SidedeskBridge
from desk import DeskCard
from storage import Storage


# ---------------------------------------------------------------------------
# WebSocket manager
# ---------------------------------------------------------------------------

class WSManager:
    """Manages connected WebSocket clients for real-time push."""

    def __init__(self) -> None:
        self.clients: list[WebSocket] = []

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.clients.append(ws)

    def disconnect(self, ws: WebSocket) -> None:
        if ws in self.clients:
            self.clients.remove(ws)

    async def broadcast(self, event: str, data: dict) -> None:
        payload = json.dumps({"event": event, "data": data})
        dead: list[WebSocket] = []
        for ws in self.clients:
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(ws)


ws_manager = WSManager()
storage = Storage()


@asynccontextmanager
async def lifespan(app: FastAPI):
    storage.ensure_welcome()
    print("[Sidedesk] Agent v2 starting on port", os.getenv("PORT", "3100"))
    yield
    if bridge.session:
        await bridge.end_session()
    storage.close()


app = FastAPI(title="Sidedesk Agent", lifespan=lifespan)
bridge = SidedeskBridge()

# Expose ws_manager and storage on bridge so it can broadcast
bridge.ws_manager = ws_manager
bridge.storage = storage

# Static files — serve web app
WEB_DIR = Path(__file__).parent / "web"
if WEB_DIR.exists():
    app.mount("/web", StaticFiles(directory=str(WEB_DIR)), name="web")

# Attachments directory
ATTACHMENTS_DIR = Path.home() / ".sidedesk" / "attachments"
ATTACHMENTS_DIR.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# File Attachments
# ---------------------------------------------------------------------------

@app.post("/attachments")
async def upload_attachments(request: Request):
    """Upload one or more files via multipart form data."""
    form = await request.form()
    files = []
    for key in form:
        upload = form[key]
        if not hasattr(upload, "read"):
            continue
        file_id = uuid.uuid4().hex[:8]
        filename = upload.filename or "unnamed"
        file_dir = ATTACHMENTS_DIR / file_id
        file_dir.mkdir(parents=True, exist_ok=True)
        file_path = file_dir / filename
        content = await upload.read()
        file_path.write_bytes(content)
        mime_type = upload.content_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
        files.append({
            "id": file_id,
            "filename": filename,
            "url": f"/attachments/{file_id}/{filename}",
            "size": len(content),
            "mime_type": mime_type,
        })
    if not files:
        raise HTTPException(status_code=400, detail="No files uploaded")
    return {"files": files}


@app.get("/attachments/{file_id}/{filename}")
async def serve_attachment(file_id: str, filename: str):
    """Serve an uploaded attachment file."""
    file_path = ATTACHMENTS_DIR / file_id / filename
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    mime_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    return FileResponse(str(file_path), media_type=mime_type, filename=filename)


# ---------------------------------------------------------------------------
# Root — serve web UI
# ---------------------------------------------------------------------------

@app.get("/")
async def root(request: Request):
    index = WEB_DIR / "index.html"
    if index.exists():
        return FileResponse(str(index))
    return {
        "status": "ok",
        "service": "sidedesk-agent",
        "version": "2.0",
        "session": bridge.get_status() if bridge.session else None,
    }


@app.get("/api/status")
async def api_status():
    return {
        "status": "ok",
        "service": "sidedesk-agent",
        "version": "2.0",
        "session": bridge.get_status() if bridge.session else None,
        "unread": storage.count_unread(),
    }


# ---------------------------------------------------------------------------
# WebSocket endpoint
# ---------------------------------------------------------------------------

@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws_manager.connect(ws)
    try:
        # Send initial state
        await ws.send_text(json.dumps({
            "event": "connected",
            "data": {
                "session": bridge.get_status(),
                "unread": storage.count_unread(),
            },
        }))
        # Keep alive — listen for client messages
        while True:
            data = await ws.receive_text()
            # Client can send pings or commands
            msg = json.loads(data)
            if msg.get("type") == "ping":
                await ws.send_text(json.dumps({"event": "pong", "data": {}}))
    except WebSocketDisconnect:
        ws_manager.disconnect(ws)
    except Exception:
        ws_manager.disconnect(ws)


# ---------------------------------------------------------------------------
# Session endpoints (backward-compatible with voice-channel)
# ---------------------------------------------------------------------------

@app.post("/session/start")
async def session_start(request: Request):
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass
    skip_push = body.get("skip_push", False)
    result = await bridge.start_session(skip_push=skip_push)
    if "error" in result:
        raise HTTPException(status_code=409 if "already" in result["error"].lower() else 500, detail=result["error"])
    await ws_manager.broadcast("call.started", result)
    return result


@app.post("/session/join")
async def session_join(request: Request):
    """Join an existing session — returns a user token for the current room."""
    if not bridge.session:
        raise HTTPException(status_code=404, detail="No active session to join")

    result = bridge.generate_user_token()
    if "error" in result:
        raise HTTPException(status_code=500, detail=result["error"])
    return result


@app.post("/session/say-and-listen")
async def session_say_and_listen(request: Request):
    body = await request.json()
    message = body.get("message", "")
    timeout = body.get("timeout", 45000) / 1000

    if not message:
        raise HTTPException(status_code=400, detail="message is required")

    try:
        response = await bridge.say_and_listen(message, timeout=timeout)
        return {"response": response}
    except RuntimeError as e:
        raise HTTPException(status_code=408, detail=str(e))


@app.post("/session/say")
async def session_say(request: Request):
    body = await request.json()
    message = body.get("message", "")

    if not message:
        raise HTTPException(status_code=400, detail="message is required")

    try:
        await bridge.say(message)
        return {"success": True}
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/session/listen")
async def session_listen(request: Request):
    body = await request.json()
    timeout = body.get("timeout", 45000) / 1000

    try:
        response = await bridge.listen(timeout=timeout)
        return {"response": response}
    except RuntimeError as e:
        raise HTTPException(status_code=408, detail=str(e))


@app.get("/session/status")
async def session_status():
    return bridge.get_status()


@app.post("/session/end")
async def session_end():
    result = await bridge.end_session()
    if "error" in result:
        raise HTTPException(status_code=400, detail=result["error"])
    await ws_manager.broadcast("call.ended", result)
    return result


# ---------------------------------------------------------------------------
# Text endpoints (replaces SMS via push notifications)
# ---------------------------------------------------------------------------

@app.post("/text")
async def text_send(request: Request):
    body = await request.json()
    message = body.get("message", "")

    if not message:
        raise HTTPException(status_code=400, detail="message is required")

    success = await bridge.send_text(message)
    return {"success": success}


@app.post("/text-and-ask")
async def text_and_ask(request: Request):
    body = await request.json()
    message = body.get("message", "")
    timeout = body.get("timeout", 300000) / 1000

    if not message:
        raise HTTPException(status_code=400, detail="message is required")

    try:
        response = await bridge.text_and_ask(message, timeout=timeout)
        return {"response": response}
    except RuntimeError as e:
        raise HTTPException(status_code=408, detail=str(e))


@app.post("/text-reply")
async def text_reply(request: Request):
    body = await request.json()
    reply_id = body.get("id", "")
    text = body.get("text", "")

    if not reply_id or not text:
        raise HTTPException(status_code=400, detail="id and text are required")

    fut = bridge._pending_text_replies.pop(reply_id, None)
    if fut and not fut.done():
        fut.set_result(text)
        return {"success": True}
    return {"success": False, "error": "No pending reply with that ID"}


# ---------------------------------------------------------------------------
# Desk card endpoints — now with persistence + WebSocket broadcast
# ---------------------------------------------------------------------------

@app.post("/desk/push")
async def desk_push(request: Request):
    body = await request.json()
    card_data = body.get("card")

    if not card_data:
        raise HTTPException(status_code=400, detail="card is required")

    card = DeskCard.from_dict(card_data)

    # Persist to SQLite
    msg = storage.insert_message(
        type=card.type.value,
        title=card.title,
        data=card.data,
        sender=card_data.get("sender", "Sidedesk Agent"),
        message_id=card.id,
        thread_id=card_data.get("thread_id"),
        thread_subject=card_data.get("thread_subject", card.title),
    )

    # Push to iOS via RPC
    await bridge.push_card(card)

    # Broadcast to web clients
    await ws_manager.broadcast("message.new", msg.to_dict())

    return {"success": True, "card_id": card.id, "message_id": msg.id}


@app.post("/desk/update")
async def desk_update(request: Request):
    body = await request.json()
    card_id = body.get("id", "")
    updates = body.get("updates", {})

    if not card_id:
        raise HTTPException(status_code=400, detail="id is required")

    card = await bridge.update_card(card_id, updates)
    if not card:
        raise HTTPException(status_code=404, detail="Card not found")

    # Update in SQLite
    msg = storage.update_message(card_id, **updates)

    # Broadcast to web clients
    if msg:
        await ws_manager.broadcast("message.updated", msg.to_dict())

    return {"success": True}


@app.post("/desk/clear")
async def desk_clear(request: Request):
    body = await request.json()
    card_id = body.get("id")
    await bridge.clear_cards(card_id)

    # Soft delete in SQLite
    if card_id:
        storage.update_message(card_id, status="deleted")
        await ws_manager.broadcast("message.deleted", {"id": card_id})
    else:
        # Mark all as deleted
        for msg in storage.list_messages(status="inbox"):
            storage.update_message(msg.id, status="deleted")
        await ws_manager.broadcast("message.deleted", {"all": True})

    return {"success": True}


@app.get("/desk/cards")
async def desk_cards():
    return {"cards": bridge.desk.to_list()}


# ---------------------------------------------------------------------------
# Message API (v2 — REST for web app)
# ---------------------------------------------------------------------------

@app.get("/messages")
async def list_messages(
    status: str | None = Query(None),
    read: bool | None = Query(None),
    thread_id: str | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    messages = storage.list_messages(
        status=status, read=read, thread_id=thread_id, limit=limit, offset=offset
    )
    return {"messages": [m.to_dict() for m in messages], "count": len(messages)}


@app.get("/messages/{message_id}")
async def get_message(message_id: str):
    msg = storage.get_message(message_id)
    if not msg:
        raise HTTPException(status_code=404, detail="Message not found")
    replies = storage.get_replies(message_id)
    return {"message": msg.to_dict(), "replies": [r.to_dict() for r in replies]}


@app.patch("/messages/{message_id}")
async def patch_message(message_id: str, request: Request):
    body = await request.json()
    allowed = {"read", "status"}
    updates = {k: v for k, v in body.items() if k in allowed}

    if not updates:
        raise HTTPException(status_code=400, detail="No valid fields to update")

    msg = storage.update_message(message_id, **updates)
    if not msg:
        raise HTTPException(status_code=404, detail="Message not found")

    await ws_manager.broadcast("message.updated", msg.to_dict())
    return {"message": msg.to_dict()}


@app.post("/messages")
async def create_message(request: Request):
    """Store a user-sent reply."""
    body = await request.json()
    text = body.get("text", "")
    reply_to = body.get("reply_to")
    attachment_ids = body.get("attachment_ids", [])

    if not text:
        raise HTTPException(status_code=400, detail="text is required")

    # If replying to a message, store as reply and as a new message
    thread_id = None
    if reply_to:
        parent = storage.get_message(reply_to)
        if parent:
            thread_id = parent.thread_id
            storage.insert_reply(reply_to, text)

    # Build attachment metadata from uploaded file IDs
    attachments = []
    for aid in attachment_ids:
        aid_dir = ATTACHMENTS_DIR / aid
        if aid_dir.exists() and aid_dir.is_dir():
            for fp in aid_dir.iterdir():
                if fp.is_file():
                    mime_type = mimetypes.guess_type(fp.name)[0] or "application/octet-stream"
                    attachments.append({
                        "id": aid,
                        "filename": fp.name,
                        "size": fp.stat().st_size,
                        "mime_type": mime_type,
                    })
                    break

    data = {"message": text}
    if attachments:
        data["attachments"] = attachments

    msg = storage.insert_message(
        type="text",
        title="Reply",
        data=data,
        sender="You",
        status="sent",
        thread_id=thread_id,
    )

    await ws_manager.broadcast("message.new", msg.to_dict())

    # If bridge has an active session, forward the reply
    if bridge.session and bridge._get_user_identity():
        try:
            await bridge.session.room.local_participant.perform_rpc(
                destination_identity=bridge._get_user_identity(),
                method="sidedesk.user_reply",
                payload=json.dumps({"text": text, "reply_to": reply_to}),
                response_timeout=5.0,
            )
        except Exception:
            pass

    return {"message": msg.to_dict()}


# ---------------------------------------------------------------------------
# Threads API
# ---------------------------------------------------------------------------

@app.get("/threads")
async def list_threads():
    threads = storage.list_threads()
    result = []
    for t in threads:
        msgs = storage.list_messages(thread_id=t.id, limit=1)
        result.append({
            **t.to_dict(),
            "latest_message": msgs[0].to_dict() if msgs else None,
            "message_count": len(storage.list_messages(thread_id=t.id, limit=100)),
        })
    return {"threads": result}


# ---------------------------------------------------------------------------
# Device registration (iOS app calls this to register for push)
# ---------------------------------------------------------------------------

@app.post("/register-device")
async def register_device(request: Request):
    body = await request.json()
    token = body.get("device_token", "")
    if not token:
        raise HTTPException(status_code=400, detail="device_token is required")
    bridge.set_device_token(token)
    return {"success": True}


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "3100"))
    uvicorn.run(app, host="0.0.0.0", port=port)
