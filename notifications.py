"""APNs VoIP push notification sender."""

from __future__ import annotations

import json
import os
import time
import httpx
import jwt


class APNsSender:
    """Sends VoIP push notifications via Apple Push Notification service."""

    def __init__(self) -> None:
        self.key_id = os.getenv("APNS_KEY_ID", "")
        self.team_id = os.getenv("APNS_TEAM_ID", "7277AB8379")
        self.key_path = os.getenv("APNS_KEY_PATH", "")
        self.bundle_id = os.getenv("APNS_BUNDLE_ID", "com.sebastiandoyle.sidedesk")
        self.use_sandbox = os.getenv("APNS_USE_SANDBOX", "true").lower() == "true"
        self._token: str | None = None
        self._token_expiry: float = 0

    @property
    def _apns_host(self) -> str:
        if self.use_sandbox:
            return "https://api.sandbox.push.apple.com"
        return "https://api.push.apple.com"

    def _get_token(self) -> str:
        now = time.time()
        if self._token and now < self._token_expiry:
            return self._token

        if not self.key_path or not os.path.exists(self.key_path):
            raise RuntimeError(f"APNs key not found at {self.key_path}")

        with open(self.key_path) as f:
            private_key = f.read()

        payload = {
            "iss": self.team_id,
            "iat": int(now),
        }
        self._token = jwt.encode(payload, private_key, algorithm="ES256", headers={"kid": self.key_id})
        self._token_expiry = now + 3500  # refresh before 1hr expiry
        return self._token

    async def send_voip_push(self, device_token: str, payload: dict) -> bool:
        """Send a VoIP push notification to wake the iOS app."""
        if not self.key_id or not self.key_path:
            print("[APNs] Not configured — skipping push")
            return False

        token = self._get_token()
        url = f"{self._apns_host}/3/device/{device_token}"

        headers = {
            "authorization": f"bearer {token}",
            "apns-topic": f"{self.bundle_id}.voip",
            "apns-push-type": "voip",
            "apns-priority": "10",
            "apns-expiration": "0",
        }

        async with httpx.AsyncClient(http2=True) as client:
            try:
                resp = await client.post(url, headers=headers, json=payload, timeout=10)
                if resp.status_code == 200:
                    print(f"[APNs] VoIP push sent successfully")
                    return True
                else:
                    print(f"[APNs] Push failed: {resp.status_code} {resp.text}")
                    return False
            except Exception as e:
                print(f"[APNs] Push error: {e}")
                return False

    async def send_notification(self, device_token: str, title: str, body: str) -> bool:
        """Send a regular push notification (for /text endpoint)."""
        if not self.key_id or not self.key_path:
            print("[APNs] Not configured — skipping push")
            return False

        token = self._get_token()
        url = f"{self._apns_host}/3/device/{device_token}"

        headers = {
            "authorization": f"bearer {token}",
            "apns-topic": self.bundle_id,
            "apns-push-type": "alert",
            "apns-priority": "10",
        }

        payload = {
            "aps": {
                "alert": {"title": title, "body": body},
                "sound": "default",
            }
        }

        async with httpx.AsyncClient(http2=True) as client:
            try:
                resp = await client.post(url, headers=headers, json=payload, timeout=10)
                return resp.status_code == 200
            except Exception as e:
                print(f"[APNs] Notification error: {e}")
                return False
