import asyncio
import json

import httpx
import pytest

from src.services import bot_link


class Relay:
    def __init__(self, push_status=200, commands=()):
        self.push_status = push_status
        self.commands = list(commands)
        self.pushes = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/pair/start":
            return httpx.Response(200, json={"code": "DROPS-ABC234", "secret": "s3cret", "expires_in": 600})
        body = json.loads(request.content)
        self.pushes.append((request.headers["authorization"], body))
        return httpx.Response(self.push_status, json={"linked": True, "commands": self.commands})


@pytest.fixture
def env(tmp_path, monkeypatch):
    relay = Relay()
    local_calls = []

    def local_handler(request: httpx.Request) -> httpx.Response:
        local_calls.append((request.method, request.url.path))
        return httpx.Response(200, json={"total_claims": 3})

    monkeypatch.setattr(bot_link, "STATE_FILE", tmp_path / "bot_link.json")
    monkeypatch.setattr(
        bot_link, "_relay",
        lambda: httpx.AsyncClient(base_url="http://relay", transport=httpx.MockTransport(relay.handler)),
    )
    monkeypatch.setattr(
        bot_link, "_local",
        lambda token: httpx.AsyncClient(base_url="http://local", transport=httpx.MockTransport(local_handler)),
    )
    monkeypatch.setattr("src.web.app._get_bot_token", lambda: "tok")
    bot_link._runtime.update(results=[], last_full=0.0, claims=None, last_ok=None, error=None)
    return relay, local_calls


def test_start_pairing_stores_secret(env):
    async def go():
        res = await bot_link.start_pairing("pi")
        bot_link._task.cancel()
        return res

    assert asyncio.run(go()) == {"code": "DROPS-ABC234", "expires_in": 600}
    assert bot_link._load() == {"secret": "s3cret", "linked": False, "opted_out": False}
    assert bot_link.status()["connected"] is True


def test_push_keys_and_linked(env):
    relay, _ = env
    bot_link._save("s3cret", False)
    assert asyncio.run(bot_link.push_once()) is True
    auth, body = relay.pushes[0]
    assert auth == "Bearer s3cret"
    assert set(body) == {"version", "data", "results"}
    assert set(body["data"]) == set(bot_link.LIGHT + bot_link.FULL)
    assert bot_link.status()["linked"] is True


def test_commands_allowlist(env):
    relay, local_calls = env
    relay.commands = [
        {"id": "a", "method": "POST", "path": "/api/pause", "body": {}},
        {"id": "b", "method": "POST", "path": "/api/settings", "body": {}},
    ]
    bot_link._save("s3cret", False)
    asyncio.run(bot_link.push_once())
    assert ("POST", "/api/pause") in local_calls
    assert ("POST", "/api/settings") not in local_calls
    assert bot_link._runtime["results"] == [
        {"id": "a", "ok": True, "status": 200},
        {"id": "b", "ok": False, "status": 403},
    ]
    relay.commands = []
    asyncio.run(bot_link.push_once())
    assert relay.pushes[-1][1]["results"][0]["id"] == "a"
    assert bot_link._runtime["results"] == []


def test_401_clears_secret(env):
    relay, _ = env
    relay.push_status = 401
    bot_link._save("s3cret", True)
    assert asyncio.run(bot_link.push_once()) is None
    assert bot_link.status() == {"connected": False, "linked": False, "last_ok": None, "error": None}


def test_sibling_secret_found_and_opt_out_respected(tmp_path, monkeypatch):
    from src.services import bot_link

    me, other = tmp_path / "data2", tmp_path / "data"
    me.mkdir(); other.mkdir()
    (other / "bot_link.json").write_text('{"secret": "s1", "linked": true}')
    monkeypatch.setattr(bot_link, "IS_FROZEN", False)
    monkeypatch.setattr(bot_link, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(bot_link, "STATE_FILE", me / "bot_link.json")
    assert bot_link._sibling_secret() == "s1"
    (other / "bot_link.json").write_text('{"secret": "s1", "linked": false}')
    assert bot_link._sibling_secret() is None
    bot_link.unlink()
    assert bot_link._load()["opted_out"] is True


def test_sibling_lookup_on_desktop_uses_neighbour_folders(tmp_path, monkeypatch):
    from src.services import bot_link

    main, copy = tmp_path / "TwitchDropsMiner", tmp_path / "TwitchDropsMiner2"
    main.mkdir(); copy.mkdir()
    (main / "bot_link.json").write_text('{"secret": "m", "linked": true}')
    monkeypatch.setattr(bot_link, "IS_FROZEN", True)
    monkeypatch.setattr(bot_link, "DATA_DIR", copy)
    monkeypatch.setattr(bot_link, "STATE_FILE", copy / "bot_link.json")
    assert bot_link._sibling_secret() == "m"
