"""Desk card models and state management."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Any


class CardType(str, Enum):
    TEXT = "text"
    CODE = "code"
    TABLE = "table"
    PROGRESS = "progress"


@dataclass
class DeskCard:
    type: CardType
    title: str
    data: dict[str, Any]
    id: str = field(default_factory=lambda: str(uuid.uuid4())[:8])

    def to_json(self) -> str:
        return json.dumps({"id": self.id, "type": self.type.value, "title": self.title, "data": self.data})

    @classmethod
    def from_dict(cls, d: dict) -> DeskCard:
        return cls(
            id=d.get("id", str(uuid.uuid4())[:8]),
            type=CardType(d["type"]),
            title=d["title"],
            data=d["data"],
        )


class DeskState:
    """Manages the current set of cards on the desk."""

    def __init__(self) -> None:
        self.cards: list[DeskCard] = []

    def push(self, card: DeskCard) -> None:
        # If a card with same ID exists, update it in place
        for i, existing in enumerate(self.cards):
            if existing.id == card.id:
                self.cards[i] = card
                return
        self.cards.insert(0, card)  # newest on top

    def update(self, card_id: str, updates: dict) -> DeskCard | None:
        for card in self.cards:
            if card.id == card_id:
                if "title" in updates:
                    card.title = updates["title"]
                if "data" in updates:
                    card.data.update(updates["data"])
                return card
        return None

    def clear(self, card_id: str | None = None) -> None:
        if card_id:
            self.cards = [c for c in self.cards if c.id != card_id]
        else:
            self.cards.clear()

    def to_list(self) -> list[dict]:
        return [{"id": c.id, "type": c.type.value, "title": c.title, "data": c.data} for c in self.cards]
