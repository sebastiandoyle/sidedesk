"""Sidedesk Agent — FastAPI server on :3100.

Drop-in replacement for voice-channel. Same HTTP API surface,
backed by LiveKit WebRTC instead of Twilio.
"""

from __future__ import annotations

import os
from contextlib import asynccontextmanager

from dotenv import load_dotenv

load_dotenv()

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from bridge import SidedeskBridge
from desk import DeskCard


@asynccontextmanager
async def lifespan(app: FastAPI):
    print("[Sidedesk] Agent starting on port", os.getenv("PORT", "3100"))
    yield
    # Cleanup: end any active session
    if bridge.session:
        await bridge.end_session()


app = FastAPI(title="Sidedesk Agent", lifespan=lifespan)
bridge = SidedeskBridge()


# ---------------------------------------------------------------------------
# Health / Status
# ---------------------------------------------------------------------------

@app.get("/")
async def root():
    return {
        "status": "ok",
        "service": "sidedesk-agent",
        "session": bridge.get_status() if bridge.session else None,
    }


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
    return result


@app.post("/session/say-and-listen")
async def session_say_and_listen(request: Request):
    body = await request.json()
    message = body.get("message", "")
    timeout = body.get("timeout", 45000) / 1000  # ms → seconds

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


# ---------------------------------------------------------------------------
# Text reply (iOS app sends typed reply for text-and-ask)
# ---------------------------------------------------------------------------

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
# Desk card endpoints (NEW)
# ---------------------------------------------------------------------------

@app.post("/desk/push")
async def desk_push(request: Request):
    body = await request.json()
    card_data = body.get("card")

    if not card_data:
        raise HTTPException(status_code=400, detail="card is required")

    card = DeskCard.from_dict(card_data)
    await bridge.push_card(card)
    return {"success": True, "card_id": card.id}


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
    return {"success": True}


@app.post("/desk/clear")
async def desk_clear(request: Request):
    body = await request.json()
    card_id = body.get("id")
    await bridge.clear_cards(card_id)
    return {"success": True}


@app.get("/desk/cards")
async def desk_cards():
    return {"cards": bridge.desk.to_list()}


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
