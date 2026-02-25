"""SQLite message persistence for Sidedesk v2.

Stores messages, threads, and user replies in ~/.sidedesk/messages.db.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from dataclasses import dataclass, field
from typing import Any


DB_DIR = os.path.expanduser("~/.sidedesk")
DB_PATH = os.path.join(DB_DIR, "messages.db")


@dataclass
class Message:
    id: str
    thread_id: str
    type: str  # text, code, table, progress
    title: str
    data: dict[str, Any]
    sender: str
    status: str  # inbox, sent, deleted
    read: bool
    created_at: float
    updated_at: float

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "thread_id": self.thread_id,
            "type": self.type,
            "title": self.title,
            "data": self.data,
            "sender": self.sender,
            "status": self.status,
            "read": self.read,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


@dataclass
class Thread:
    id: str
    subject: str
    created_at: float

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "subject": self.subject,
            "created_at": self.created_at,
        }


@dataclass
class UserReply:
    id: str
    message_id: str
    text: str
    created_at: float

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "message_id": self.message_id,
            "text": self.text,
            "created_at": self.created_at,
        }


class Storage:
    """SQLite-backed message store."""

    def __init__(self, db_path: str = DB_PATH) -> None:
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS threads (
                id TEXT PRIMARY KEY,
                subject TEXT NOT NULL,
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'text',
                title TEXT NOT NULL,
                data_json TEXT NOT NULL DEFAULT '{}',
                sender TEXT NOT NULL DEFAULT 'Sidedesk Agent',
                status TEXT NOT NULL DEFAULT 'inbox',
                read INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL,
                FOREIGN KEY (thread_id) REFERENCES threads(id)
            );

            CREATE TABLE IF NOT EXISTS user_replies (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at REAL NOT NULL,
                FOREIGN KEY (message_id) REFERENCES messages(id)
            );

            CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
            CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);
            CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_replies_message ON user_replies(message_id);
        """)
        self.db.commit()

    # -- Threads --

    def create_thread(self, subject: str, thread_id: str | None = None) -> Thread:
        now = time.time()
        tid = thread_id or str(uuid.uuid4())[:8]
        self.db.execute(
            "INSERT INTO threads (id, subject, created_at) VALUES (?, ?, ?)",
            (tid, subject, now),
        )
        self.db.commit()
        return Thread(id=tid, subject=subject, created_at=now)

    def get_thread(self, thread_id: str) -> Thread | None:
        row = self.db.execute(
            "SELECT * FROM threads WHERE id = ?", (thread_id,)
        ).fetchone()
        if not row:
            return None
        return Thread(id=row["id"], subject=row["subject"], created_at=row["created_at"])

    def list_threads(self) -> list[Thread]:
        rows = self.db.execute(
            "SELECT * FROM threads ORDER BY created_at DESC"
        ).fetchall()
        return [Thread(id=r["id"], subject=r["subject"], created_at=r["created_at"]) for r in rows]

    def get_or_create_thread(self, subject: str, thread_id: str | None = None) -> Thread:
        if thread_id:
            existing = self.get_thread(thread_id)
            if existing:
                return existing
        return self.create_thread(subject, thread_id)

    # -- Messages --

    def insert_message(
        self,
        *,
        type: str = "text",
        title: str,
        data: dict | None = None,
        sender: str = "Sidedesk Agent",
        status: str = "inbox",
        thread_id: str | None = None,
        thread_subject: str | None = None,
        message_id: str | None = None,
    ) -> Message:
        now = time.time()
        mid = message_id or str(uuid.uuid4())[:8]

        # Auto-create thread
        thread_subject = thread_subject or title
        thread = self.get_or_create_thread(thread_subject, thread_id)

        self.db.execute(
            """INSERT INTO messages
               (id, thread_id, type, title, data_json, sender, status, read, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)""",
            (mid, thread.id, type, title, json.dumps(data or {}), sender, status, now, now),
        )
        self.db.commit()
        return Message(
            id=mid,
            thread_id=thread.id,
            type=type,
            title=title,
            data=data or {},
            sender=sender,
            status=status,
            read=False,
            created_at=now,
            updated_at=now,
        )

    def get_message(self, message_id: str) -> Message | None:
        row = self.db.execute(
            "SELECT * FROM messages WHERE id = ?", (message_id,)
        ).fetchone()
        if not row:
            return None
        return self._row_to_message(row)

    def list_messages(
        self,
        *,
        status: str | None = None,
        read: bool | None = None,
        thread_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[Message]:
        query = "SELECT * FROM messages WHERE 1=1"
        params: list[Any] = []

        if status:
            query += " AND status = ?"
            params.append(status)
        if read is not None:
            query += " AND read = ?"
            params.append(1 if read else 0)
        if thread_id:
            query += " AND thread_id = ?"
            params.append(thread_id)

        query += " ORDER BY created_at DESC LIMIT ? OFFSET ?"
        params.extend([limit, offset])

        rows = self.db.execute(query, params).fetchall()
        return [self._row_to_message(r) for r in rows]

    def update_message(self, message_id: str, **kwargs: Any) -> Message | None:
        msg = self.get_message(message_id)
        if not msg:
            return None

        now = time.time()
        updates = []
        params = []

        if "read" in kwargs:
            updates.append("read = ?")
            params.append(1 if kwargs["read"] else 0)
        if "status" in kwargs:
            updates.append("status = ?")
            params.append(kwargs["status"])
        if "title" in kwargs:
            updates.append("title = ?")
            params.append(kwargs["title"])
        if "data" in kwargs:
            merged = {**msg.data, **kwargs["data"]}
            updates.append("data_json = ?")
            params.append(json.dumps(merged))

        if not updates:
            return msg

        updates.append("updated_at = ?")
        params.append(now)
        params.append(message_id)

        self.db.execute(
            f"UPDATE messages SET {', '.join(updates)} WHERE id = ?",
            params,
        )
        self.db.commit()
        return self.get_message(message_id)

    def count_unread(self, status: str = "inbox") -> int:
        row = self.db.execute(
            "SELECT COUNT(*) as cnt FROM messages WHERE status = ? AND read = 0",
            (status,),
        ).fetchone()
        return row["cnt"] if row else 0

    # -- User replies --

    def insert_reply(self, message_id: str, text: str) -> UserReply:
        now = time.time()
        rid = str(uuid.uuid4())[:8]
        self.db.execute(
            "INSERT INTO user_replies (id, message_id, text, created_at) VALUES (?, ?, ?, ?)",
            (rid, message_id, text, now),
        )
        self.db.commit()
        return UserReply(id=rid, message_id=message_id, text=text, created_at=now)

    def get_replies(self, message_id: str) -> list[UserReply]:
        rows = self.db.execute(
            "SELECT * FROM user_replies WHERE message_id = ? ORDER BY created_at ASC",
            (message_id,),
        ).fetchall()
        return [
            UserReply(id=r["id"], message_id=r["message_id"], text=r["text"], created_at=r["created_at"])
            for r in rows
        ]

    # -- Welcome message --

    def ensure_welcome(self) -> None:
        """Insert a welcome email on first launch (empty DB)."""
        count = self.db.execute("SELECT COUNT(*) as cnt FROM messages").fetchone()["cnt"]
        if count > 0:
            return

        self.insert_message(
            type="text",
            title="Welcome to Sidedesk",
            data={
                "message": (
                    "This is your inbox. Messages from your assistant appear here, "
                    "just like emails.\n\n"
                    "You can read messages, reply to them by typing in the box below, "
                    "or start a voice call by clicking on an agent in the left panel.\n\n"
                    "When your assistant finishes a task or finds information you asked for, "
                    "it will send you a new message here. You can browse old messages any time, "
                    "even when the assistant is not running.\n\n"
                    "To get started, try clicking on the Sidedesk Agent in the panel on the left "
                    "and pressing Voice Call."
                )
            },
            sender="Sidedesk",
            thread_subject="Welcome to Sidedesk",
        )

    # -- Helpers --

    def _row_to_message(self, row: sqlite3.Row) -> Message:
        return Message(
            id=row["id"],
            thread_id=row["thread_id"],
            type=row["type"],
            title=row["title"],
            data=json.loads(row["data_json"]),
            sender=row["sender"],
            status=row["status"],
            read=bool(row["read"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def close(self) -> None:
        self.db.close()
