import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from src.services import irc_service


def test_server_close_ends_the_connection_instead_of_spinning():
    svc = irc_service.IRCService.__new__(irc_service.IRCService)
    svc._twitch = MagicMock()
    svc._twitch._auth_state.access_token = "t"
    svc._twitch._auth_state.user_login = "u"
    svc._running = True
    svc._current_channel = None

    async def run():
        reader = asyncio.StreamReader()
        reader.feed_data(b":tmi.twitch.tv 001 u :Welcome\r\n")
        reader.feed_eof()
        writer = MagicMock()
        writer.drain = AsyncMock()
        with patch.object(irc_service.asyncio, "open_connection", AsyncMock(return_value=(reader, writer))):
            # before the fix this never returned (readline() at EOF spins); wait_for would time out
            await asyncio.wait_for(svc._connect(), timeout=2)

    with pytest.raises(ConnectionError):
        asyncio.run(run())
