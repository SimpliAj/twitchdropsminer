from __future__ import annotations

import re
from functools import cached_property
from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from src.config.constants import JsonType


class Game:
    """Represents a Twitch game/category."""

    # Special Events and IRL campaigns can span multiple streamed categories.
    SPECIAL_GAME_IDS: frozenset[int] = frozenset({509663, 509672})

    def __init__(self, data: JsonType):
        self.id: int = int(data["id"])
        self.name: str = data.get("displayName") or data["name"]
        if "slug" in data:
            self.slug = data["slug"]
        # Store box art URL if available (used for game icons in UI); some come as a size template
        art = data.get("boxArtURL")
        self.box_art_url: str | None = art.replace("{width}x{height}", "120x160") if isinstance(art, str) and art else None
        if self.box_art_url:
            Game._known_art[self.id] = self.box_art_url

    # Box art seen on any campaign, so a game built from stream data (no art) shows it too.
    _known_art: dict[int, str] = {}  # noqa: RUF012

    @property
    def icon_url(self) -> str:
        # Stream data carries no box art. Twitch serves most categories by id like this, but some
        # (e.g. GTA VI, IGDB-named) only as a grey placeholder, so known campaign art comes first.
        return (
            self.box_art_url
            or Game._known_art.get(self.id)
            or f"https://static-cdn.jtvnw.net/ttv-boxart/{self.id}-120x160.jpg"
        )

    def __str__(self) -> str:
        return self.name

    def __repr__(self) -> str:
        return f"Game({self.id}, {self.name})"

    def __eq__(self, other: object) -> bool:
        if isinstance(other, self.__class__):
            return self.id == other.id
        return NotImplemented

    def __hash__(self) -> int:
        return self.id

    def is_special(self) -> bool:
        """Return whether this category supports cross-category campaigns."""
        return self.id in self.SPECIAL_GAME_IDS

    @cached_property
    def slug(self) -> str:
        """
        Converts the game name into a slug, useable for the GQL API.
        """
        # remove specific characters
        slug_text = re.sub(r"\'", "", self.name.lower())
        # remove non alpha-numeric characters
        slug_text = re.sub(r"\W+", "-", slug_text)
        # strip and collapse dashes
        slug_text = re.sub(r"-{2,}", "-", slug_text.strip("-"))
        return slug_text
