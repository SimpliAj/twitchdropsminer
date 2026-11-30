"""Relay client: links this miner to the Discord bot over outbound HTTPS only (no public URL)."""

from __future__ import annotations

import asyncio
import logging
import os
import secrets
import time
from datetime import datetime, timezone

from src.config.paths import DATA_DIR, IS_FROZEN, PROJECT_ROOT
from src.utils.json_utils import json_load, json_save
from src.version import __version__


logger = logging.getLogger("TwitchDrops")

RELAY_URL = os.environ.get("TDM_BOT_RELAY_URL", "https://tdm-helper.simpliaj.xyz")
STATE_FILE = DATA_DIR / "bot_link.json"
PUSH_INTERVAL = 15
FULL_INTERVAL = 300
LIGHT = ("/api/status", "/api/stats", "/api/idle-watch/status")
FULL = ("/api/wanted-items", "/api/campaigns", "/api/drops-history", "/api/predictions")
ALLOWED_COMMANDS = {
    ("POST", "/api/pause"),
    ("POST", "/api/resume"),
    ("POST", "/api/idle-watch/switch"),
    ("POST", "/api/daily-points"),
}

_task: asyncio.Task | None = None
_runtime: dict = {"results": [], "last_full": 0.0, "claims": None, "last_ok": None, "error": None}


def _load() -> dict:
    return json_load(STATE_FILE, {"secret": "", "linked": False, "opted_out": False})


def _save(secret: str, linked: bool, opted_out: bool = False) -> None:
    json_save(STATE_FILE, {"secret": secret, "linked": linked, "opted_out": opted_out})


def _sibling_secret() -> str | None:
    """The secret of another linked miner on this computer (Pi instances, desktop parallel copies)."""
    pattern = (DATA_DIR.parent, "TwitchDropsMiner*/bot_link.json") if IS_FROZEN else (PROJECT_ROOT, "data*/bot_link.json")
    for path in sorted(pattern[0].glob(pattern[1])):
        if path.resolve() == STATE_FILE.resolve():
            continue
        state = json_load(path, {"secret": "", "linked": False, "opted_out": False})
        if state["secret"] and state["linked"]:
            return state["secret"]
    return None


async def _join_sibling() -> None:
    """Link this miner to the same Discord user as a linked sibling, unless it was disconnected on purpose."""
    while True:
        state = _load()
        if state["secret"] or state["opted_out"]:
            return
        sibling = _sibling_secret()
        if sibling:
            try:
                async with _relay() as relay:
                    resp = await relay.post(
                        "/v1/pair/sibling",
                        json={"name": os.environ.get("TDM_LABEL", "")[:40]},
                        headers={"Authorization": f"Bearer {sibling}"},
                    )
                if resp.status_code == 200:
                    _save(resp.json()["secret"], True)
                    logger.info("bot_link: linked to Discord together with another miner on this computer")
                    ensure_running()
                    return
            except Exception as e:  # network errors (httpx is imported lazily)
                logger.warning("bot_link: joining a linked miner failed: %s", type(e).__name__)
        await asyncio.sleep(60)


def _relay():
    import httpx  # lazy: a missing package must never stop the miner from starting

    return httpx.AsyncClient(base_url=RELAY_URL, timeout=15)


def _local(token: str):
    import httpx

    from src.web.app import app  # lazy: app imports this module's endpoints

    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1",
        headers={"X-Bot-Token": token},
        timeout=30,
    )


def status() -> dict:
    state = _load()
    return {
        "connected": bool(state["secret"]),
        "linked": bool(state["secret"]) and bool(state["linked"]),
        "last_ok": _runtime["last_ok"],
        "error": _runtime["error"],
    }


def unlink() -> None:
    _save("", False, opted_out=True)  # remembered, so it doesn't rejoin a linked sibling by itself
    _runtime.update(results=[], last_full=0.0, claims=None, last_ok=None, error=None)


def ensure_running() -> None:
    global _task
    if _task is None or _task.done():
        _task = asyncio.create_task(_run())


def _local_token() -> str:
    """The token this client reads its own API with; created when missing."""
    from src.web.app import _get_bot_token, _save_bot_token

    token = _get_bot_token()
    if not token:
        token = secrets.token_hex(32)
        _save_bot_token(token)
    return token


async def start_pairing(name: str) -> dict:
    _local_token()
    async with _relay() as relay:
        resp = await relay.post("/v1/pair/start", json={"name": name[:40]})
    resp.raise_for_status()
    data = resp.json()
    _save(data["secret"], False)
    _runtime.update(results=[], last_full=0.0, claims=None, error=None)
    if _task is not None and not _task.done():
        _task.cancel()
    ensure_running()
    return {"code": data["code"], "expires_in": data.get("expires_in", 600)}


async def _fetch(local, paths) -> dict:
    data = {}
    for path in paths:
        try:
            resp = await local.get(path)
            if resp.status_code == 200:
                data[path] = resp.json()
        except Exception as e:
            logger.warning("bot_link: reading %s failed: %s", path, type(e).__name__)
    return data


async def _execute(local, cmd: dict) -> dict:
    method, path = str(cmd.get("method", "")).upper(), str(cmd.get("path", ""))
    if (method, path) not in ALLOWED_COMMANDS:
        logger.warning("bot_link: refused command %s %s", method, path)
        return {"id": cmd.get("id"), "ok": False, "status": 403}
    try:
        resp = await local.request(method, path, json=cmd.get("body") or {})
        return {"id": cmd.get("id"), "ok": resp.status_code < 400, "status": resp.status_code}
    except Exception as e:
        logger.warning("bot_link: command %s failed: %s", path, type(e).__name__)
        return {"id": cmd.get("id"), "ok": False, "status": 500}


async def push_once() -> bool | None:
    """One push cycle. True ok, False retry later, None when the relay forgot us (secret cleared)."""
    state = _load()
    if not state["secret"]:
        return None
    token = _local_token()
    async with _local(token) as local:
        data = await _fetch(local, LIGHT)
        claims = (data.get("/api/stats") or {}).get("total_claims")
        full_due = time.monotonic() - _runtime["last_full"] >= FULL_INTERVAL
        extra = FULL if full_due else (("/api/drops-history",) if claims != _runtime["claims"] else ())
        data.update(await _fetch(local, extra))
        sent = list(_runtime["results"])
        try:
            async with _relay() as relay:
                resp = await relay.post(
                    "/v1/push",
                    json={"version": __version__, "data": data, "results": sent},
                    headers={"Authorization": f"Bearer {state['secret']}"},
                )
        except Exception as e:  # network errors (httpx is imported lazily)
            _runtime["error"] = f"relay unreachable ({type(e).__name__})"
            return False
        if resp.status_code == 401:
            if state["linked"]:
                unlink()  # /unlink in Discord: stay disconnected
            else:
                _save("", False)  # a code nobody redeemed expired: may still join a linked sibling
                start_if_linked()
            return None
        if resp.status_code != 200:
            _runtime["error"] = f"relay HTTP {resp.status_code}"
            return False
        body = resp.json()
        _runtime["results"] = [r for r in _runtime["results"] if r not in sent]
        if full_due:
            _runtime["last_full"] = time.monotonic()
        if body.get("full") and not full_due:
            _runtime["last_full"] = 0.0  # the bot is missing the big keys (just linked / restarted)
        _runtime["claims"] = claims
        for cmd in body.get("commands") or []:
            _runtime["results"].append(await _execute(local, cmd))
        _runtime["soon"] = bool(body.get("commands"))  # report the new state quickly
    if bool(body.get("linked")) != bool(state["linked"]):
        _save(state["secret"], bool(body.get("linked")))
    _runtime["last_ok"] = datetime.now(timezone.utc).isoformat()
    _runtime["error"] = None
    return True


async def _run() -> None:
    delay = PUSH_INTERVAL
    while True:
        try:
            ok = await push_once()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("bot_link: push failed: %s", type(e).__name__)
            _runtime["error"] = type(e).__name__
            ok = False
        if ok is None:
            return
        delay = PUSH_INTERVAL if ok else min(delay * 2, 300)
        if ok and _runtime.pop("soon", False):
            delay = 6  # the relay accepts a push every 5 s
        await asyncio.sleep(delay)


_join_task: asyncio.Task | None = None


def start_if_linked() -> None:
    global _join_task
    state = _load()
    if state["secret"]:
        ensure_running()
    elif not state["opted_out"] and (_join_task is None or _join_task.done()):
        _join_task = asyncio.create_task(_join_sibling())
