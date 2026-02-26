"""Bridge between HTTP API and LiveKit room.

Manages the LiveKit room connection, audio pipeline (TTS/STT),
and RPC communication with the iOS app.
"""

from __future__ import annotations

import asyncio
import json
import os
import struct
import time
from dataclasses import dataclass
from pathlib import Path

from livekit import api, rtc

from desk import DeskCard, DeskState
from notifications import APNsSender


@dataclass
class SessionInfo:
    room_name: str
    room: rtc.Room
    started_at: float
    status: str  # "waiting" | "active" | "ending"
    user_identity: str | None = None


class SidedeskBridge:
    """Manages LiveKit room connection and audio pipeline."""

    def __init__(self) -> None:
        self.livekit_url = os.getenv("LIVEKIT_URL", "")
        self.livekit_api_key = os.getenv("LIVEKIT_API_KEY", "")
        self.livekit_api_secret = os.getenv("LIVEKIT_API_SECRET", "")
        self.deepgram_key = os.getenv("DEEPGRAM_API_KEY", "")

        self.session: SessionInfo | None = None
        self.desk = DeskState()
        self.apns = APNsSender()
        self._token_path = Path.home() / ".sidedesk" / "device_token"
        self._device_token: str | None = self._load_device_token()

        # Pending text-and-ask responses
        self._pending_text_replies: dict[str, asyncio.Future] = {}

        # v2: set by server.py after init
        self.ws_manager = None
        self.storage = None

    # -- Device token management (set by iOS app via registration) --

    def _load_device_token(self) -> str | None:
        if self._token_path.exists():
            token = self._token_path.read_text().strip()
            if token:
                print(f"[Bridge] Loaded persisted device token: {token[:20]}...")
                return token
        return None

    def set_device_token(self, token: str) -> None:
        self._device_token = token
        self._token_path.parent.mkdir(parents=True, exist_ok=True)
        self._token_path.write_text(token)
        print(f"[Bridge] Device token persisted to {self._token_path}")

    # -- Session lifecycle --

    async def start_session(self, skip_push: bool = False) -> dict:
        """Create a LiveKit room, join it, and notify iOS app."""
        if self.session:
            return {"error": "Session already active", "room": self.session.room_name}

        if not self.livekit_url:
            return {"error": "LiveKit not configured"}

        room_name = f"sidedesk-{int(time.time())}"

        # Create room via LiveKit server API
        lk_api = api.LiveKitAPI(
            url=self.livekit_url,
            api_key=self.livekit_api_key,
            api_secret=self.livekit_api_secret,
        )
        try:
            await lk_api.room.create_room(api.CreateRoomRequest(name=room_name))
        finally:
            await lk_api.aclose()

        # Generate tokens
        agent_token = (
            api.AccessToken(api_key=self.livekit_api_key, api_secret=self.livekit_api_secret)
            .with_identity("sidedesk-agent")
            .with_grants(api.VideoGrants(room_join=True, room=room_name))
            .to_jwt()
        )

        user_token = (
            api.AccessToken(api_key=self.livekit_api_key, api_secret=self.livekit_api_secret)
            .with_identity("sebastian")
            .with_grants(api.VideoGrants(room_join=True, room=room_name))
            .to_jwt()
        )

        # Join room as agent
        room = rtc.Room()

        @room.on("participant_connected")
        def on_participant_connected(participant: rtc.RemoteParticipant):
            if self.session:
                self.session.status = "active"
                self.session.user_identity = participant.identity
            print(f"[Bridge] User connected: {participant.identity}")

        @room.on("participant_disconnected")
        def on_participant_disconnected(participant: rtc.RemoteParticipant):
            print(f"[Bridge] User disconnected: {participant.identity}")

        @room.on("disconnected")
        def on_disconnected():
            print("[Bridge] Room disconnected")
            self.session = None

        await room.connect(self.livekit_url, agent_token)

        # Register RPC handlers for iOS → agent communication
        @room.local_participant.register_rpc_method("sidedesk.text_reply")
        async def on_text_reply(data: rtc.RpcInvocationData) -> str:
            """iOS app sends typed reply for text-and-ask."""
            payload = json.loads(data.payload)
            reply_id = payload.get("id", "")
            reply_text = payload.get("text", "")
            fut = self._pending_text_replies.pop(reply_id, None)
            if fut and not fut.done():
                fut.set_result(reply_text)
            return json.dumps({"ok": True})

        @room.local_participant.register_rpc_method("sidedesk.register_device")
        async def on_register_device(data: rtc.RpcInvocationData) -> str:
            """iOS app registers its APNs device token."""
            payload = json.loads(data.payload)
            self._device_token = payload.get("device_token", "")
            print(f"[Bridge] Device token registered: {self._device_token[:20]}...")
            return json.dumps({"ok": True})

        self.session = SessionInfo(
            room_name=room_name,
            room=room,
            started_at=time.time(),
            status="waiting",
        )

        # Send VoIP push to wake iOS app
        push_payload = {
            "type": "incoming_call",
            "room_name": room_name,
            "token": user_token,
            "livekit_url": self.livekit_url,
            "caller_name": "Sidedesk Agent",
        }
        if self._device_token and not skip_push:
            await self.apns.send_voip_push(self._device_token, push_payload)

        return {
            "success": True,
            "room_name": room_name,
            "user_token": user_token,
            "livekit_url": self.livekit_url,
            "message": "Calling Sebastian...",
        }

    def generate_user_token(self) -> dict:
        """Generate a fresh user token for the current session."""
        if not self.session:
            return {"error": "No active session"}

        user_token = (
            api.AccessToken(api_key=self.livekit_api_key, api_secret=self.livekit_api_secret)
            .with_identity("sebastian")
            .with_grants(api.VideoGrants(room_join=True, room=self.session.room_name))
            .to_jwt()
        )

        return {
            "success": True,
            "room_name": self.session.room_name,
            "user_token": user_token,
            "livekit_url": self.livekit_url,
        }

    async def end_session(self) -> dict:
        """Disconnect from the room and clean up."""
        if not self.session:
            return {"error": "No active session"}

        try:
            await self.session.room.disconnect()
        except Exception:
            pass

        self.session = None
        self.desk.clear()

        # Cancel pending text replies
        for fut in self._pending_text_replies.values():
            if not fut.done():
                fut.set_exception(Exception("Session ended"))
        self._pending_text_replies.clear()

        return {"success": True}

    def get_status(self) -> dict:
        if not self.session:
            return {"active": False}
        return {
            "active": True,
            "status": self.session.status,
            "room_name": self.session.room_name,
            "startedAt": self.session.started_at,
        }

    # -- Voice: say-and-listen, say, listen --

    async def say_and_listen(self, message: str, timeout: float = 45.0) -> str:
        """Speak a message via RPC to iOS, then listen for response."""
        session = self._require_session()

        user_identity = self._get_user_identity()
        if not user_identity:
            raise RuntimeError("No user connected to the room")

        response = await session.room.local_participant.perform_rpc(
            destination_identity=user_identity,
            method="sidedesk.say_and_listen",
            payload=json.dumps({"message": message}),
            response_timeout=timeout,
        )

        result = json.loads(response)
        return result.get("response", "[no response]")

    async def say(self, message: str) -> None:
        """Speak a message without waiting for response."""
        session = self._require_session()

        user_identity = self._get_user_identity()
        if not user_identity:
            raise RuntimeError("No user connected to the room")

        await session.room.local_participant.perform_rpc(
            destination_identity=user_identity,
            method="sidedesk.say",
            payload=json.dumps({"message": message}),
            response_timeout=10.0,
        )

    async def listen(self, timeout: float = 45.0) -> str:
        """Wait for the user to speak."""
        session = self._require_session()

        user_identity = self._get_user_identity()
        if not user_identity:
            raise RuntimeError("No user connected to the room")

        response = await session.room.local_participant.perform_rpc(
            destination_identity=user_identity,
            method="sidedesk.listen",
            payload=json.dumps({"timeout": timeout}),
            response_timeout=timeout + 5,
        )

        result = json.loads(response)
        return result.get("response", "[no response]")

    # -- Text (push notifications) --

    async def send_text(self, message: str) -> bool:
        """Send a push notification (replaces SMS)."""
        if self._device_token:
            return await self.apns.send_notification(
                self._device_token, "Sidedesk", message
            )
        print("[Bridge] No device token — cannot send text")
        return False

    async def text_and_ask(self, message: str, timeout: float = 300.0) -> str:
        """Send push notification and wait for typed reply from app."""
        reply_id = f"reply-{int(time.time())}"

        # Push the question to the inbox so web clients see it and can reply
        if self.storage and self.ws_manager:
            msg = self.storage.insert_message(
                type="text",
                title="Question",
                data={"body": message, "reply_id": reply_id, "style": "callout"},
                sender="Sidedesk Agent",
            )
            await self.ws_manager.broadcast("message.new", msg.to_dict())

        # Send notification with reply_id
        if self._device_token:
            await self.apns.send_notification(
                self._device_token,
                "Sidedesk",
                message,
            )

        # If we have an active session, also send via RPC
        if self.session and self._get_user_identity():
            try:
                await self.session.room.local_participant.perform_rpc(
                    destination_identity=self._get_user_identity(),
                    method="sidedesk.text_and_ask",
                    payload=json.dumps({"id": reply_id, "message": message}),
                    response_timeout=5.0,
                )
            except Exception:
                pass  # RPC delivery is best-effort

        # Wait for reply
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self._pending_text_replies[reply_id] = fut

        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError:
            self._pending_text_replies.pop(reply_id, None)
            raise RuntimeError("Timed out waiting for reply")

    # -- Desk cards --

    async def push_card(self, card: DeskCard) -> None:
        """Push a card to the desk (and to the iOS app via RPC)."""
        self.desk.push(card)
        await self._send_desk_rpc("desk.push", card.to_json())

    async def update_card(self, card_id: str, updates: dict) -> DeskCard | None:
        """Update a card on the desk."""
        card = self.desk.update(card_id, updates)
        if card:
            await self._send_desk_rpc("desk.update", card.to_json())
        return card

    async def clear_cards(self, card_id: str | None = None) -> None:
        """Clear cards from the desk."""
        self.desk.clear(card_id)
        payload = json.dumps({"id": card_id} if card_id else {"all": True})
        await self._send_desk_rpc("desk.clear", payload)

    async def _send_desk_rpc(self, method: str, payload: str) -> None:
        """Send a desk RPC to the iOS app."""
        if not self.session:
            return
        user_identity = self._get_user_identity()
        if not user_identity:
            return
        try:
            await self.session.room.local_participant.perform_rpc(
                destination_identity=user_identity,
                method=method,
                payload=payload,
                response_timeout=5.0,
            )
        except Exception as e:
            print(f"[Bridge] Desk RPC failed: {e}")

    # -- Helpers --

    def _require_session(self) -> SessionInfo:
        if not self.session or self.session.status not in ("active", "waiting"):
            raise RuntimeError("No active voice session")
        return self.session

    def _get_user_identity(self) -> str | None:
        if not self.session:
            return None
        # Check connected participants
        for identity in self.session.room.remote_participants:
            return identity
        return self.session.user_identity
