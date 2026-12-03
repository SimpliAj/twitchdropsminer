from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from src.services.stream_selector import _deadline


def _campaign(window_end=None, days=10):
    return SimpleNamespace(ends_at=datetime.now(timezone.utc) + timedelta(days=days), window_end=window_end)


def test_open_daily_window_is_the_deadline():
    window = datetime.now(timezone.utc) + timedelta(hours=5)
    c = _campaign(window.strftime("%Y-%m-%dT%H:%M:%SZ"))
    assert abs((_deadline(c) - window).total_seconds()) < 1


def test_normal_campaign_uses_its_end():
    c = _campaign()
    assert _deadline(c) == c.ends_at
    c = SimpleNamespace(ends_at=c.ends_at)  # plain DropsCampaign has no window_end
    assert _deadline(c) == c.ends_at


def test_past_or_late_window_is_ignored():
    past = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    c = _campaign(past)
    assert _deadline(c) == c.ends_at
    late = (datetime.now(timezone.utc) + timedelta(days=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    c = _campaign(late)
    assert _deadline(c) == c.ends_at


def test_game_icon_uses_art_known_from_a_campaign():
    from src.models.game import Game

    Game({"id": "1867279146", "name": "Grand Theft Auto VI",
          "boxArtURL": "https://static-cdn.jtvnw.net/ttv-boxart/1867279146_IGDB-{width}x{height}.jpg"})
    from_stream = Game({"id": "1867279146", "name": "Grand Theft Auto VI"})
    assert from_stream.icon_url == "https://static-cdn.jtvnw.net/ttv-boxart/1867279146_IGDB-120x160.jpg"
    assert Game({"id": "999", "name": "X"}).icon_url.endswith("/999-120x160.jpg")


def test_daily_watch_lookup_remembers_box_art():
    import asyncio
    from unittest.mock import AsyncMock, MagicMock, patch

    from src.models.game import Game
    from src.services import daily_watch

    data = {"data": {"game": {"id": "424242", "boxArtURL": "https://static-cdn.jtvnw.net/ttv-boxart/424242_IGDB-120x160.jpg",
                              "streams": {"edges": []}}}}
    dw = daily_watch.DailyWatch.__new__(daily_watch.DailyWatch)
    dw._twitch = MagicMock()
    with patch.object(daily_watch, "anonymous_gql", AsyncMock(return_value=data)):
        assert asyncio.run(dw._find_channel("Some Game")) is None
    assert Game({"id": "424242", "name": "Some Game"}).icon_url.endswith("424242_IGDB-120x160.jpg")


def test_remember_box_art_looks_up_once():
    import asyncio
    from unittest.mock import AsyncMock, MagicMock, patch

    from src.models.game import Game
    from src.services import daily_watch

    g = Game({"id": "777001", "name": "No Campaign Game"})
    data = {"data": {"game": {"boxArtURL": "https://static-cdn.jtvnw.net/ttv-boxart/777001_IGDB-120x160.jpg"}}}
    gql = AsyncMock(return_value=data)
    with patch.object(daily_watch, "anonymous_gql", gql):
        asyncio.run(daily_watch.remember_box_art(MagicMock(), g))
        asyncio.run(daily_watch.remember_box_art(MagicMock(), g))
    assert gql.await_count == 1
    assert g.icon_url.endswith("777001_IGDB-120x160.jpg")
