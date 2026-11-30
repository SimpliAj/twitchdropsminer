import asyncio
import hashlib
import ipaddress
import os
import re
import json
import logging
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path

import aiohttp
import discord
from aiohttp import web
from discord import app_commands
from discord.ext import tasks

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent / ".env")
except ImportError:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
log = logging.getLogger("twitchdrops_bot")

BOT_TOKEN = os.environ.get("DISCORD_BOT_TOKEN")
if not BOT_TOKEN:
    raise RuntimeError("DISCORD_BOT_TOKEN env var not set")

PAIRINGS_PATH = Path(__file__).parent / "pairings.json"
LIVE_STATS_PATH = Path(__file__).parent / "live_stats.json"

COLOR_TWITCH = 0x9147FF
COLOR_SUCCESS = 0x00B04F
COLOR_ERROR = 0xEB4A4A
COLOR_PAUSED = 0xFF9900


def _migrate_users_data(data: dict) -> dict:
    """Migrate old format {uid: pairing} to new format {uid: {name: pairing}}."""
    for uid, val in list(data.items()):
        if isinstance(val, dict) and "url" in val:
            data[uid] = {"default": val}
    return data


def load_pairings() -> dict:
    if PAIRINGS_PATH.exists():
        with open(PAIRINGS_PATH) as f:
            data = json.load(f)
        users = data.get("users", {})
        return _migrate_users_data(users)
    return {}


def save_pairings(users: dict) -> None:
    # Preserve fields written externally (e.g. profile_name set by web app)
    if PAIRINGS_PATH.exists():
        try:
            existing = json.loads(PAIRINGS_PATH.read_text()).get("users", {})
            # existing may be old or new format — migrate first
            existing = _migrate_users_data(existing)
            for uid, pairings_dict in users.items():
                if uid in existing:
                    for name, pairing in pairings_dict.items():
                        existing_pairing = existing[uid].get(name, {})
                        if existing_pairing.get("profile_name"):
                            pairing.setdefault("profile_name", existing_pairing["profile_name"])
        except Exception:
            pass
    with open(PAIRINGS_PATH, "w") as f:
        json.dump({"users": users}, f, indent=2)


def load_live_stats() -> dict[int, int]:
    if LIVE_STATS_PATH.exists():
        with open(LIVE_STATS_PATH) as f:
            data = json.load(f)
        return {int(k): int(v) for k, v in data.items()}
    return {}


def save_live_stats(refs: dict[int, int]) -> None:
    with open(LIVE_STATS_PATH, "w") as f:
        json.dump({str(k): v for k, v in refs.items()}, f, indent=2)


def get_user_pairing(users: dict, user_id: int, name: str = "default") -> dict | None:
    return users.get(str(user_id), {}).get(name)


def _channel_ids(pairing: dict, type: str) -> list[int]:
    """Return list of channel IDs (handles int, dict with 'id', or list of either)."""
    val = pairing.get("channels", {}).get(type)
    if val is None:
        return []
    if not isinstance(val, list):
        val = [val]
    ids = []
    for v in val:
        if v is None:
            continue
        if isinstance(v, dict):
            ids.append(int(v["id"]))
        else:
            ids.append(int(v))
    return ids


def _channel_entries(pairing: dict, type: str) -> list[dict]:
    """Return list of {id, name, guild} dicts for a channel type."""
    val = pairing.get("channels", {}).get(type)
    if val is None:
        return []
    if not isinstance(val, list):
        val = [val]
    entries = []
    for v in val:
        if v is None:
            continue
        if isinstance(v, dict):
            entries.append({"id": str(v["id"]), "name": v.get("name", ""), "guild": v.get("guild", "")})
        else:
            entries.append({"id": str(v), "name": "", "guild": ""})
    return entries


def get_footer_text(pairing: dict | None, suffix: str = "") -> str:
    name = (pairing or {}).get("profile_name") or "TwitchDropsMiner Bot"
    return f"{name}{suffix}"


def make_footer(embed: discord.Embed, pairing: dict | None = None, suffix: str = "") -> None:
    embed.set_footer(text=get_footer_text(pairing, suffix))
    embed.timestamp = datetime.now(timezone.utc)


def v2(embed: discord.Embed, view: discord.ui.View | None = None) -> discord.ui.LayoutView:
    """Render an embed (and the buttons of a classic view) as a Components V2 container."""
    layout = discord.ui.LayoutView(timeout=None)
    box = discord.ui.Container(accent_colour=embed.colour or COLOR_TWITCH)
    title = embed.title or ""
    head = "\n".join(x for x in (f"## {title}" if title else "", embed.description or "") if x)
    if embed.thumbnail and embed.thumbnail.url and head:
        box.add_item(discord.ui.Section(discord.ui.TextDisplay(head), accessory=discord.ui.Thumbnail(embed.thumbnail.url)))
    elif head:
        box.add_item(discord.ui.TextDisplay(head))
    for field in embed.fields:
        box.add_item(discord.ui.Separator(visible=False))
        box.add_item(discord.ui.TextDisplay(f"**{field.name}**\n{field.value}"))
    if embed.image and embed.image.url:
        box.add_item(discord.ui.MediaGallery(discord.MediaGalleryItem(embed.image.url)))
    if embed.url:
        box.add_item(discord.ui.ActionRow(discord.ui.Button(label="Open", url=embed.url)))
    if view is not None:
        rows: dict[int, list] = {}
        for item in list(view.children):
            rows.setdefault(item.row or 0, []).append(item)
        if rows:
            box.add_item(discord.ui.Separator())
        for _, items in sorted(rows.items()):
            for item in items:
                view.remove_item(item)
            box.add_item(discord.ui.ActionRow(*items))
    footer = embed.footer.text if embed.footer else ""
    if embed.timestamp:
        footer = f"{footer} · <t:{int(embed.timestamp.timestamp())}:R>" if footer else f"<t:{int(embed.timestamp.timestamp())}:R>"
    if footer:
        box.add_item(discord.ui.TextDisplay(f"-# {footer}"))
    layout.add_item(box)
    return layout


GITHUB_URL = "https://github.com/SimpliAj/twitchdropsminer"


def _num(value) -> int:
    """A count from a linked (untrusted) dashboard: whole numbers only, anything else is 0."""
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and abs(value) < 10**12 else 0


def _clean_snapshot(snap) -> dict:
    """A stored live-stats snapshot with only well-typed, bounded values."""
    if not isinstance(snap, dict):
        return {}
    strategies = snap.get("strategies") if isinstance(snap.get("strategies"), dict) else {}
    return {
        **{k: _num(snap.get(k)) for k in ("drops", "wins", "losses", "net", "staked")},
        "strategies": {k[:40]: _num(v) for k, v in list(strategies.items())[:10] if isinstance(k, str)},
        "seen": snap["seen"] if isinstance(snap.get("seen"), str) else "",
        "today": _num(snap.get("today")),
        "day": snap["day"] if isinstance(snap.get("day"), str) else "",
    }


def live_stats_layout(
    total_drops: int, today_drops: int, total_cp: int, cp_today: int, online: int, miners: int,
    wins: int, losses: int, net: int, staked: int, strategy: str | None,
    extra: discord.ui.View | None = None,
) -> discord.ui.LayoutView:
    """The public live stats card (Components V2)."""
    layout = discord.ui.LayoutView(timeout=None)
    box = discord.ui.Container(accent_colour=COLOR_TWITCH)
    head = (
        "## 📊 TwitchDropsMiner\n"
        f"-# Live stats from all linked miners · 🟢 {online} of {miners} online"
    )
    if client.user and client.user.display_avatar:
        box.add_item(discord.ui.Section(discord.ui.TextDisplay(head), accessory=discord.ui.Thumbnail(client.user.display_avatar.url)))
    else:
        box.add_item(discord.ui.TextDisplay(head))
    box.add_item(discord.ui.Separator())
    box.add_item(discord.ui.TextDisplay(
        f"🎁 **Drops**\n**{today_drops:,}** today · {total_drops:,} total\n\n"
        f"💰 **Channel points**\n**{cp_today:,}** today · {total_cp:,} total"
    ))
    if wins + losses:
        sign = "+" if net >= 0 else "−"
        lines = (
            f"🎲 **Predictions**\n✅ {wins:,} won · ❌ {losses:,} lost · {wins * 100 // (wins + losses)}% win rate\n"
            f"Net **{sign}{abs(net):,}** pts from {staked:,} staked"
        )
        if strategy:
            lines += f" · most used: {strategy.replace('_', ' ').title()}"
        box.add_item(discord.ui.Separator(visible=False))
        box.add_item(discord.ui.TextDisplay(lines))
    box.add_item(discord.ui.Separator())
    box.add_item(discord.ui.ActionRow(
        discord.ui.Button(label="GitHub", url=GITHUB_URL, emoji="⭐"),
        discord.ui.Button(label="Download", url=f"{GITHUB_URL}/releases/latest", emoji="⬇️"),
        discord.ui.Button(label="Wiki", url=f"{GITHUB_URL}/wiki", emoji="📖"),
    ))
    if extra is not None:
        items = list(extra.children)
        for item in items:
            extra.remove_item(item)
        if items:
            box.add_item(discord.ui.ActionRow(*items))
    box.add_item(discord.ui.TextDisplay(f"-# Updated <t:{int(datetime.now(timezone.utc).timestamp())}:R> · refreshes every 30 min"))
    layout.add_item(box)
    return layout


def error_embed(description: str) -> discord.Embed:
    e = discord.Embed(description=description, color=COLOR_ERROR)
    make_footer(e)
    return e


def success_embed(description: str) -> discord.Embed:
    e = discord.Embed(description=description, color=COLOR_SUCCESS)
    make_footer(e)
    return e


# --- Relay: TDM instances behind NAT push their data to us (see relay_protocol.md) ---
RELAY_PATHS = ("/api/status", "/api/stats", "/api/idle-watch/status", "/api/wanted-items",
               "/api/campaigns", "/api/drops-history", "/api/predictions")
RELAY_COMMANDS = ("/api/pause", "/api/resume", "/api/idle-watch/switch", "/api/daily-points")
RELAY_FRESH = 120  # seconds since last push for a relay instance to count as online
RELAY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
RELAY_PENDING: dict[str, dict] = {}  # code -> {secret_hash, name, expires}
RELAY: dict[str, dict] = {}  # secret_hash -> {data, commands, last_push, last_req, name, linked, expires}
_relay_pair_hits: dict[str, list] = {}


def _ip_bucket(ip: str) -> str:
    """Rate-limit key: the IPv4 address, or the /48 of an IPv6 address (one user easily holds a /64 or more)."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if addr.version == 6 and addr.ipv4_mapped:
        return str(addr.ipv4_mapped)
    return str(ipaddress.ip_network(f"{addr}/48", strict=False)) if addr.version == 6 else str(addr)


def _safe_name(value) -> str:
    """Instance names come from untrusted miners and end up in Discord text: letters, digits, space, _ . - only."""
    return re.sub(r"[^A-Za-z0-9 _.-]", "_", value)[:40].strip() if isinstance(value, str) else ""


def _relay_entry(name: str, linked: bool, expires: float | None = None) -> dict:
    return {"data": {}, "commands": [], "last_push": float("-inf"), "last_req": float("-inf"),
            "name": name, "linked": linked, "expires": expires}


def relay_rebuild(users_data: dict) -> None:
    for pairings in users_data.values():
        for p in (pairings or {}).values():
            if isinstance(p, dict) and str(p.get("url", "")).startswith("relay://"):
                RELAY.setdefault(p["url"][8:], _relay_entry("", True))


def _relay_purge() -> None:
    now = time.monotonic()
    for code in [c for c, v in RELAY_PENDING.items() if v["expires"] < now]:
        del RELAY_PENDING[code]
    for h in [h for h, v in RELAY.items() if not v["linked"] and v["expires"] < now]:
        del RELAY[h]


def relay_link_code(users_data: dict, uid: str, code: str, name: str = "default") -> bool:
    """Turn a pending relay code into a normal pairing for uid. False if code unknown/expired."""
    _relay_purge()
    pend = RELAY_PENDING.get(code.replace(" ", "").upper())
    if not pend or pend["secret_hash"] not in RELAY:
        return False
    del RELAY_PENDING[code.replace(" ", "").upper()]
    h = pend["secret_hash"]
    old = users_data.get(uid, {}).get(name)
    if old and str(old.get("url", "")).startswith("relay://") and old["url"][8:] != h:
        RELAY.pop(old["url"][8:], None)
    RELAY[h].update(linked=True, expires=None)
    users_data.setdefault(uid, {})[name] = {
        "url": f"relay://{h}",
        "token": "",
        "last_drop_count": 0,
        "last_drop_timestamp": None,
        "channels": {"drops": None, "logs": None, "points": None, "bets": None, "campaigns": None},
    }
    save_pairings(users_data)
    return True


async def relay_pair_start(request: web.Request) -> web.Response:
    # only nginx on this host can reach the relay port (127.0.0.1), and it overwrites X-Real-IP
    ip = (request.headers.get("X-Real-IP") if request.remote == "127.0.0.1" else None) or request.remote or "?"
    ip = _ip_bucket(ip)
    now = time.monotonic()
    hits = [t for t in _relay_pair_hits.get(ip, []) if now - t < 600]
    if len(hits) >= 10:
        _relay_pair_hits[ip] = hits
        return web.json_response({"error": "rate limited"}, status=429)
    hits.append(now)
    _relay_pair_hits[ip] = hits
    for k in [k for k, v in _relay_pair_hits.items() if not v or now - v[-1] >= 600]:
        del _relay_pair_hits[k]
    try:
        body = await request.json()
    except Exception:
        body = {}
    name = _safe_name(body.get("name") if isinstance(body, dict) else None)
    _relay_purge()
    if len(RELAY_PENDING) >= 1000:  # unlinked entries are small; never evict someone else's code
        return web.json_response({"error": "busy, try again later"}, status=429)
    while True:
        code = "DROPS-" + "".join(secrets.choice(RELAY_ALPHABET) for _ in range(6))
        if code not in RELAY_PENDING:
            break
    secret = secrets.token_urlsafe(32)
    h = hashlib.sha256(secret.encode()).hexdigest()
    RELAY_PENDING[code] = {"secret_hash": h, "name": name, "expires": now + 600}
    RELAY[h] = _relay_entry(name, False, now + 600)
    return web.json_response({"code": code, "secret": secret, "expires_in": 600})


async def relay_push(request: web.Request) -> web.Response:
    auth = request.headers.get("Authorization", "")
    secret = auth[7:].strip() if auth[:7].lower() == "bearer " else ""
    _relay_purge()
    h = hashlib.sha256(secret.encode()).hexdigest()
    entry = RELAY.get(h) if secret else None
    if entry is None:
        return web.json_response({"error": "unknown secret"}, status=401)
    now = time.monotonic()
    if now - entry["last_req"] < 5:
        return web.json_response({"error": "too fast"}, status=429)
    entry["last_req"] = now
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict):
        return web.json_response({"error": "data must be an object"}, status=400)
    for k, v in data.items():
        # before /link only the small status keys are kept: unlinked instances can't fill memory
        if k in RELAY_PATHS and (entry["linked"] or k in ("/api/status", "/api/stats", "/api/idle-watch/status")):
            entry["data"][k] = v
    entry["last_push"] = now
    cmds, entry["commands"] = entry["commands"], []
    # ask for the big keys right away after /link or a bot restart instead of waiting for TDM's 5 min cycle
    need_full = entry["linked"] and any(k not in entry["data"] for k in RELAY_PATHS)
    return web.json_response({"linked": entry["linked"], "commands": cmds, "full": need_full})


async def relay_pair_sibling(request: web.Request) -> web.Response:
    """Another miner on the same computer joins the Discord user of an already linked one (no /link)."""
    auth = request.headers.get("Authorization", "")
    secret = auth[7:].strip() if auth[:7].lower() == "bearer " else ""
    h = hashlib.sha256(secret.encode()).hexdigest() if secret else ""
    entry = RELAY.get(h)
    owner = next((uid for uid, ps in client.users_data.items()
                  for p in (ps or {}).values() if isinstance(p, dict) and p.get("url") == f"relay://{h}"), None)
    if not entry or not entry["linked"] or owner is None:
        return web.json_response({"error": "unknown secret"}, status=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    name = _safe_name(body.get("name") if isinstance(body, dict) else None) or "instance"
    pairings = client.users_data.setdefault(owner, {})
    if len(pairings) >= 10:
        return web.json_response({"error": "too many linked miners"}, status=429)
    base, n = name, 2
    while name in pairings:
        name, n = f"{base}-{n}", n + 1
    new_secret = secrets.token_urlsafe(32)
    new_h = hashlib.sha256(new_secret.encode()).hexdigest()
    RELAY[new_h] = _relay_entry(name, True)
    pairings[name] = {
        "url": f"relay://{new_h}", "token": "", "last_drop_count": 0, "last_drop_timestamp": None,
        "channels": {"drops": None, "logs": None, "points": None, "bets": None, "campaigns": None},
    }
    save_pairings(client.users_data)
    asyncio.create_task(_tell_owner_sibling(owner, name))
    return web.json_response({"secret": new_secret, "name": name})


async def _tell_owner_sibling(uid: str, name: str) -> None:
    """Every automatic join is announced to the owner, who can /unlink it."""
    try:
        user = client.get_user(int(uid)) or await client.fetch_user(int(uid))
        await user.send(view=v2(success_embed(
            f"➕ Another miner on the same computer joined your link as **{discord.utils.escape_markdown(name)}**.\n"
            f"Not yours? Run `/unlink name:{name}`."
        )))
    except Exception as e:
        log.warning("Could not tell %s about a new miner: %s", uid, type(e).__name__)


def make_relay_app() -> web.Application:
    app = web.Application(client_max_size=2 * 1024 * 1024)
    app.router.add_post("/v1/pair/start", relay_pair_start)
    app.router.add_post("/v1/push", relay_push)
    app.router.add_post("/v1/pair/sibling", relay_pair_sibling)
    return app


async def api_get(session: aiohttp.ClientSession, url: str, token: str, path: str):
    if url.startswith("relay://"):
        entry = RELAY.get(url[8:])
        if not entry or time.monotonic() - entry["last_push"] > RELAY_FRESH or path not in entry["data"]:
            raise aiohttp.ClientError("relay instance offline")
        return entry["data"][path]
    async with session.get(
        f"{url.rstrip('/')}{path}",
        headers={"X-Bot-Token": token},
        timeout=aiohttp.ClientTimeout(total=10),
    ) as resp:
        resp.raise_for_status()
        return await resp.json()


async def api_post(session: aiohttp.ClientSession, url: str, token: str, path: str, body: dict | None = None):
    if url.startswith("relay://"):
        entry = RELAY.get(url[8:])
        if not entry:
            raise aiohttp.ClientError("relay instance unknown")
        if path not in RELAY_COMMANDS:
            raise aiohttp.ClientError(f"relay path not allowed: {path}")
        if len(entry["commands"]) >= 50:
            raise aiohttp.ClientError("relay command queue full")
        entry["commands"].append({"id": secrets.token_hex(8), "method": "POST", "path": path, "body": body or {}})
        return {"queued": True}
    async with session.post(
        f"{url.rstrip('/')}{path}",
        headers={"X-Bot-Token": token},
        json=body or {},
        timeout=aiohttp.ClientTimeout(total=10),
    ) as resp:
        resp.raise_for_status()
        return await resp.json()


async def build_dashboard_embed(session: aiohttp.ClientSession, url: str, token: str, pairing: dict | None = None) -> discord.Embed:
    try:
        status_data = await api_get(session, url, token, "/api/status")
    except Exception:
        e = discord.Embed(title="TwitchDropsMiner — Dashboard", description="❌ Dashboard unreachable", color=COLOR_ERROR)
        make_footer(e, pairing, " • Updates every 30s")
        return e

    paused = status_data.get("paused", False)
    status_str = status_data.get("status", "")
    login_info = status_data.get("login", {})
    account = login_info.get("user_login") if isinstance(login_info, dict) else str(login_info)

    watching_login = None
    if "watching:" in status_str.lower():
        watching_login = status_str.split(":")[-1].strip()

    if paused:
        color, state_line = COLOR_PAUSED, "⏸️  **Paused**"
    elif "idle" in status_str.lower():
        color, state_line = 0x5865F2, "💤  **Idle Watching**"
    elif status_str:
        color, state_line = COLOR_SUCCESS, "🟢  **Mining Drops**"
    else:
        color, state_line = COLOR_ERROR, "🔴  **Unknown**"

    # Watching + channel points → second line of description
    watch_line = None
    try:
        idle_data = await api_get(session, url, token, "/api/idle-watch/status")
        w_login = idle_data.get("watching")
        w_name = idle_data.get("display_name") or w_login
        online = idle_data.get("online", False)
        if w_name:
            watching_login = w_login or watching_login
            watch_line = f"📺 **{w_name}**  {'🟢 Live' if online else '⚫ Offline'}"
            if watching_login:
                try:
                    cp_data = await api_get(session, url, token, f"/api/channel-points/{watching_login}")
                    balance = cp_data.get("balance")
                    if balance is not None:
                        watch_line += f"  ·  💰 **{balance:,}** pts"
                except Exception:
                    pass
    except Exception:
        if watching_login:
            watch_line = f"📺 **{watching_login}**"

    desc_parts = [f"{state_line}  ·  👤 `{account}`" if account else state_line]
    if watch_line:
        desc_parts.append(watch_line)

    embed = discord.Embed(
        title="TwitchDropsMiner",
        description="\n".join(desc_parts),
        color=color,
    )

    # Thumbnail: next drop item image (first unclaimed benefit image from active campaign)
    try:
        camp_data = await api_get(session, url, token, "/api/campaigns")
        campaigns = camp_data.get("campaigns", []) if isinstance(camp_data, dict) else camp_data
        next_thumb = None
        for c in campaigns:
            if c.get("expired"):
                continue
            drops = c.get("drops", [])
            # prefer in-progress drop, then upcoming
            for d in drops:
                if not d.get("is_claimed"):
                    benefits = d.get("benefits", [])
                    if benefits and benefits[0].get("image_url"):
                        next_thumb = benefits[0]["image_url"]
                        break
            if next_thumb:
                break
        if next_thumb:
            embed.set_thumbnail(url=next_thumb)
    except Exception:
        pass

    # Total drops + last drop
    try:
        history = await api_get(session, url, token, "/api/drops-history")
        if isinstance(history, list):
            embed.add_field(name="📈 Drops", value=f"**{len(history)}** total", inline=True)
            if history:
                last = history[0]  # newest-first
                reward = last.get("reward") or last.get("drop") or "?"
                game = last.get("game", "")
                ts = last.get("timestamp", "")[5:10] if last.get("timestamp") else ""  # MM-DD only
                embed.add_field(
                    name="🏆 Last Drop",
                    value=f"**{reward}**\n{game}{' · ' + ts if ts else ''}",
                    inline=True,
                )
    except Exception:
        pass

    # Wanted Queue — compact single line
    try:
        wanted_data = await api_get(session, url, token, "/api/wanted-items")
        wanted_games = wanted_data.get("wanted_items", []) if isinstance(wanted_data, dict) else []
        if wanted_games:
            names = [g.get("game_name", "?") for g in wanted_games[:6]]
            suffix = f" +{len(wanted_games) - 6}" if len(wanted_games) > 6 else ""
            embed.add_field(name="🎯 Wanted", value="  ·  ".join(names) + suffix, inline=False)
        else:
            embed.add_field(name="🎯 Wanted", value="Nothing configured", inline=False)
    except Exception:
        pass

    # Prediction stats
    try:
        from collections import Counter as _Counter
        pred_data = await api_get(session, url, token, "/api/predictions")
        preds = pred_data.get("predictions", []) if isinstance(pred_data, dict) else []
        resolved = [p for p in preds if p.get("result") in ("WIN", "LOSE")]
        if resolved:
            wins = [p for p in resolved if p["result"] == "WIN"]
            losses = [p for p in resolved if p["result"] == "LOSE"]
            total_bet = sum(p.get("points_bet", 0) for p in resolved)
            total_won = sum(p.get("points_won", 0) for p in wins)
            total_lost = sum(p.get("points_bet", 0) for p in losses)
            net = total_won - total_lost
            win_rate = int(len(wins) / len(resolved) * 100) if resolved else 0
            net_str = f"+{net:,}" if net >= 0 else f"{net:,}"
            strategy_counts = _Counter(p.get("strategy", "") for p in resolved if p.get("strategy"))
            top_strategy = strategy_counts.most_common(1)[0][0] if strategy_counts else None
            pred_val = f"✅ {len(wins)}W / ❌ {len(losses)}L  ·  {win_rate}%\nNet: **{net_str} pts**  ·  Bet: {total_bet:,}"
            if top_strategy:
                pred_val += f"\nStrategy: **{top_strategy}**"
            embed.add_field(name="🎲 Predictions", value=pred_val, inline=False)
    except Exception:
        pass

    # Notification channels
    if pairing:
        notif_lines = []
        for type_key, emoji, label in [("drops", "🎁", "Drops"), ("points", "💰", "Points"), ("bets", "🎲", "Bets"), ("campaigns", "⏰", "Campaigns")]:
            entries = _channel_entries(pairing, type_key)
            if entries:
                ch_strs = [f"<#{e['id']}>" + (f" *({e['guild']})*" if e.get("guild") else "") for e in entries]
                notif_lines.append(f"{emoji} {label}: {', '.join(ch_strs)}")
        if notif_lines:
            embed.add_field(name="📢 Notifications", value="\n".join(notif_lines), inline=False)

    make_footer(embed, pairing, " • Auto-updates on change")
    return embed


class DashboardView(discord.ui.View):
    def __init__(self, owner_id: int, bot: "TwitchDropsBot", pairing_name: str = "default"):
        super().__init__(timeout=None)
        self.owner_id = owner_id
        self.bot = bot
        self.pairing_name = pairing_name

    def _pairing(self) -> dict | None:
        return self.bot.users_data.get(str(self.owner_id), {}).get(self.pairing_name)

    async def _owner_check(self, interaction: discord.Interaction) -> bool:
        if interaction.user.id != self.owner_id:
            await interaction.response.send_message(
                "❌ Only the person who linked this dashboard can use these buttons.",
                ephemeral=True,
            )
            return False
        return True

    async def _after_command(self, interaction: discord.Interaction, pairing: dict, what: str) -> None:
        """Relay miners run commands on their next check-in: say so, then refresh the card twice."""
        if not str(pairing.get("url", "")).startswith("relay://"):
            async with aiohttp.ClientSession() as session:
                new_embed = await build_dashboard_embed(session, pairing["url"], pairing["token"])
            await interaction.message.edit(view=v2(new_embed, DashboardView(self.owner_id, self.bot, self.pairing_name)))
            return
        await interaction.followup.send(f"⏳ {what} sent to your miner. The dashboard updates in a few seconds.", ephemeral=True)
        message = interaction.message

        async def refresh_later() -> None:
            for wait in (8, 12):
                await asyncio.sleep(wait)
                try:
                    async with aiohttp.ClientSession() as session:
                        new_embed = await build_dashboard_embed(session, pairing["url"], pairing["token"])
                    await message.edit(view=v2(new_embed, DashboardView(self.owner_id, self.bot, self.pairing_name)))
                except Exception as e:
                    log.debug("Dashboard refresh after command failed: %s", e)

        asyncio.create_task(refresh_later())

    async def _update_embed(self, interaction: discord.Interaction):
        pairing = self._pairing()
        if not pairing:
            return
        async with aiohttp.ClientSession() as session:
            new_embed = await build_dashboard_embed(session, pairing["url"], pairing["token"], pairing)
        await interaction.message.edit(view=v2(new_embed, DashboardView(self.owner_id, self.bot, self.pairing_name)))

    @discord.ui.button(label="⏸️ Pause/Resume", style=discord.ButtonStyle.primary, row=0)
    async def toggle_pause(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._owner_check(interaction):
            return
        pairing = self._pairing()
        if not pairing:
            await interaction.response.send_message("❌ No dashboard linked.", ephemeral=True)
            return
        await interaction.response.defer()
        try:
            async with aiohttp.ClientSession() as session:
                status = await api_get(session, pairing["url"], pairing["token"], "/api/status")
                paused = status.get("paused", False)
                await api_post(session, pairing["url"], pairing["token"], "/api/resume" if paused else "/api/pause")
            await self._after_command(interaction, pairing, "Resume" if paused else "Pause")
        except Exception as e:
            log.warning("Pause toggle error: %s", e)

    @discord.ui.button(label="🎮 Switch Mode", style=discord.ButtonStyle.secondary, row=0)
    async def switch_mode(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._owner_check(interaction):
            return
        pairing = self._pairing()
        if not pairing:
            await interaction.response.send_message("❌ No dashboard linked.", ephemeral=True)
            return
        await interaction.response.defer()
        try:
            async with aiohttp.ClientSession() as session:
                await api_post(session, pairing["url"], pairing["token"], "/api/idle-watch/switch", {})
            await self._after_command(interaction, pairing, "Mode switch")
        except Exception as e:
            log.warning("Switch mode error: %s", e)

    @discord.ui.button(label="📋 Campaigns", style=discord.ButtonStyle.secondary, row=0)
    async def show_campaigns(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._owner_check(interaction):
            return
        pairing = self._pairing()
        if not pairing:
            await interaction.response.send_message("❌ No dashboard linked.", ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True)
        try:
            async with aiohttp.ClientSession() as session:
                data = await api_get(session, pairing["url"], pairing["token"], "/api/campaigns")
            campaigns = data.get("campaigns", []) if isinstance(data, dict) else data
            embed = discord.Embed(title="🎮 Active Campaigns", color=COLOR_TWITCH)
            if campaigns:
                lines = []
                for camp in campaigns[:10]:
                    name = camp.get("name") or "Unknown"
                    drops = camp.get("drops", [])
                    claimed = sum(1 for d in drops if d.get("is_claimed"))
                    total = len(drops)
                    game = camp.get("game_name", "")
                    bar = "█" * int(claimed / total * 8) + "░" * (8 - int(claimed / total * 8)) if total else "░" * 8
                    lines.append(f"**{name}**\n{game + ' · ' if game else ''}`{bar}` {claimed}/{total} drops")
                embed.description = "\n\n".join(lines)
            else:
                embed.description = "No active campaigns."
            make_footer(embed)
            await interaction.followup.send(view=v2(embed), ephemeral=True)
        except Exception as e:
            await interaction.followup.send(view=v2(error_embed(f"❌ Error: {e}")), ephemeral=True)

    @discord.ui.button(label="🏆 Last Drops", style=discord.ButtonStyle.secondary, row=1)
    async def show_drops(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._owner_check(interaction):
            return
        pairing = self._pairing()
        if not pairing:
            await interaction.response.send_message("❌ No dashboard linked.", ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True)
        try:
            async with aiohttp.ClientSession() as session:
                history = await api_get(session, pairing["url"], pairing["token"], "/api/drops-history")
            embed = discord.Embed(title="🎁 Recent Drops", color=COLOR_TWITCH)
            if history:
                lines = []
                for drop in history[:10]:  # newest-first
                    game = drop.get("game", "?")
                    reward = drop.get("reward") or drop.get("drop") or "?"
                    ts = drop.get("timestamp", "")[:10] if drop.get("timestamp") else ""
                    lines.append(f"**{reward}**\n{game}{' · ' + ts if ts else ''}")
                embed.description = "\n\n".join(lines)
            else:
                embed.description = "No drops claimed yet."
            make_footer(embed)
            await interaction.followup.send(view=v2(embed), ephemeral=True)
        except Exception as e:
            await interaction.followup.send(view=v2(error_embed(f"❌ Error: {e}")), ephemeral=True)

    @discord.ui.button(label="🔄 Refresh", style=discord.ButtonStyle.secondary, row=1)
    async def do_refresh(self, interaction: discord.Interaction, button: discord.ui.Button):
        if not await self._owner_check(interaction):
            return
        pairing = self._pairing()
        if not pairing:
            await interaction.response.send_message("❌ No dashboard linked.", ephemeral=True)
            return
        await interaction.response.defer()
        try:
            async with aiohttp.ClientSession() as session:
                new_embed = await build_dashboard_embed(session, pairing["url"], pairing["token"])
            await interaction.message.edit(view=v2(new_embed, DashboardView(self.owner_id, self.bot, self.pairing_name)))
        except Exception as e:
            log.debug("Refresh error: %s", e)


class TwitchDropsBot(discord.Client):
    def __init__(self):
        intents = discord.Intents.default()
        # Components V2 text pings like normal messages; streamer-chosen titles must never ping anyone
        super().__init__(intents=intents, allowed_mentions=discord.AllowedMentions.none())
        self.tree = app_commands.CommandTree(self)
        self.users_data: dict = {}
        self._live_stats_messages: dict[int, int] = load_live_stats()
        self._live_stats_last_update: float = 0.0

    async def _build_global_stats(self, session: aiohttp.ClientSession | None = None, owner_uid: str | None = None, extra: discord.ui.View | None = None, fetch: bool = True) -> discord.ui.LayoutView:
        """Live stats card. fetch=False only uses what the last background pass stored (instant)."""
        total_drops = 0
        today_drops = 0
        from zoneinfo import ZoneInfo
        from collections import Counter
        today_str = datetime.now(ZoneInfo("Europe/Vienna")).strftime("%Y-%m-%d")
        cp_today_total = 0
        total_cp = 0
        pred_wins = 0
        pred_losses = 0
        pred_net = 0
        pred_total_bet = 0
        strategy_counter: Counter = Counter()
        online = 0
        miners = 0

        # Only iterate the requesting user's pairings (or all if no owner specified)
        source = {owner_uid: self.users_data[owner_uid]} if owner_uid and owner_uid in self.users_data else self.users_data
        async def fetch_one(pairing: dict) -> tuple[dict | None, int]:
            """(fresh snapshot, drops today) from one miner; (None, 0) when it doesn't answer."""
            try:
                # /api/stats has the uncapped lifetime total (drops-history keeps 500)
                stats, history, pred_data = await asyncio.wait_for(asyncio.gather(
                    api_get(session, pairing["url"], pairing["token"], "/api/stats"),
                    api_get(session, pairing["url"], pairing["token"], "/api/drops-history"),
                    api_get(session, pairing["url"], pairing["token"], "/api/predictions"),
                ), timeout=8)
            except Exception:
                return None, 0
            snap = {"drops": _num(stats.get("total_claims")) if isinstance(stats, dict) else 0,
                    "wins": 0, "losses": 0, "net": 0, "staked": 0, "strategies": {}}
            preds = pred_data.get("predictions", []) if isinstance(pred_data, dict) else []
            for pr in (preds if isinstance(preds, list) else [])[:5000]:
                if not isinstance(pr, dict):
                    continue
                if isinstance(pr.get("strategy"), str) and pr["strategy"]:
                    snap["strategies"][pr["strategy"]] = snap["strategies"].get(pr["strategy"], 0) + 1
                bet = _num(pr.get("points_bet"))
                if pr.get("result") == "WIN":
                    snap["wins"] += 1
                    snap["net"] += _num(pr.get("points_won")) - bet
                    snap["staked"] += bet
                elif pr.get("result") == "LOSE":
                    snap["losses"] += 1
                    snap["net"] -= bet
                    snap["staked"] += bet
            today = 0
            if isinstance(history, list):
                today = sum(
                    1 for d in history
                    if isinstance(d, dict) and isinstance(d.get("timestamp"), str) and d["timestamp"].startswith(today_str)
                )
            snap["seen"] = datetime.now(timezone.utc).isoformat()
            snap["today"], snap["day"] = today, today_str
            return _clean_snapshot(snap), today

        pairings = [
            pairing for pairings_dict in source.values() for pairing in (pairings_dict or {}).values()
            if isinstance(pairing, dict) and pairing.get("url")
        ]
        if fetch and session is not None:
            results = await asyncio.gather(*(fetch_one(pairing) for pairing in pairings))  # all at once
        else:
            results = [(None, 0)] * len(pairings)
        fresh_after = datetime.now(timezone.utc).timestamp() - 2400  # answered in the last pass(es)
        changed = False
        for pairing, (fresh, today) in zip(pairings, results):
            miners += 1
            if fresh is not None:
                pairing["live_cache"] = fresh
                changed = True
                online += 1
                today_drops += today
            snap = fresh if fresh is not None else _clean_snapshot(pairing.get("live_cache"))  # offline: last known totals
            if fresh is None and not fetch and snap.get("seen"):
                try:
                    if datetime.fromisoformat(snap["seen"]).timestamp() >= fresh_after:
                        online += 1
                        if snap.get("day") == today_str:
                            today_drops += snap.get("today", 0)
                except ValueError:
                    pass
            total_drops += snap.get("drops", 0)
            pred_wins += snap.get("wins", 0)
            pred_losses += snap.get("losses", 0)
            pred_net += snap.get("net", 0)
            pred_total_bet += snap.get("staked", 0)
            strategy_counter.update(snap.get("strategies", {}))
            total_cp += _num(pairing.get("cp_total_earned"))
            if pairing.get("cp_today_date") == today_str:
                cp_today_total += _num(pairing.get("cp_today"))
        if changed:
            save_pairings(self.users_data)

        return live_stats_layout(
            total_drops, today_drops, total_cp, cp_today_total, online, miners,
            pred_wins, pred_losses, pred_net, pred_total_bet,
            strategy_counter.most_common(1)[0][0] if strategy_counter else None, extra,
        )

    async def setup_hook(self):
        self.users_data = load_pairings()
        relay_rebuild(self.users_data)
        await self._start_relay(int(os.environ.get("RELAY_PORT", "8791")))
        if self.users_data:
            log.info("Loaded pairings for users: %s", list(self.users_data.keys()))
        else:
            log.info("No pairings loaded (fresh start)")

        register_commands(self)
        await self.tree.sync()
        log.info("Slash commands synced globally")
        self.poll_task.start()

    async def _start_relay(self, port: int) -> web.AppRunner:
        self._relay_runner = web.AppRunner(make_relay_app(), access_log=None)
        await self._relay_runner.setup()
        await web.TCPSite(self._relay_runner, "127.0.0.1", port).start()
        log.info("Relay listening on 127.0.0.1:%s", port)
        return self._relay_runner

    async def close(self):
        runner = getattr(self, "_relay_runner", None)
        if runner:
            await runner.cleanup()
        await super().close()

    async def on_ready(self):
        log.info("Logged in as %s (ID: %s)", self.user, self.user.id)

    @tasks.loop(seconds=30)
    async def poll_task(self):
        if not self.users_data:
            return
        # Reload from disk to pick up external changes (e.g. profile_name set by web app)
        fresh = load_pairings()
        for uid, fresh_pairings in fresh.items():
            if uid in self.users_data:
                for name, fresh_pairing in fresh_pairings.items():
                    if name in self.users_data[uid]:
                        profile_name = fresh_pairing.get("profile_name") or ""
                        self.users_data[uid][name]["profile_name"] = profile_name

        async with aiohttp.ClientSession() as session:
            for user_id, pairings_dict in list(self.users_data.items()):
                for pairing_name, pairing in list(pairings_dict.items()):
                    try:
                        drop_count = pairing.get("last_drop_count", 0)
                        watching_channel = None
                        cp_balance = None
                        paused = False

                        # Check for new drops. Tracked by timestamp, not list length:
                        # /api/drops-history is capped at 500 entries (oldest evicted
                        # first), so once an account's lifetime total passes 500,
                        # len(history) gets stuck at 500 forever and a length-based
                        # diff never detects a new drop again — confirmed live, this
                        # is exactly why drop notifications silently stopped once an
                        # account crossed 500 total claimed drops.
                        history = await api_get(session, pairing["url"], pairing["token"], "/api/drops-history")
                        if isinstance(history, list):
                            drop_count = len(history)
                            last_ts = pairing.get("last_drop_timestamp")
                            if last_ts is None:
                                # First poll after upgrading from count-based tracking
                                # (or a brand new pairing) — start tracking from here
                                # instead of retroactively announcing all of history.
                                new_drops = []
                            else:
                                new_drops = [d for d in history if d.get("timestamp", "") > last_ts]
                            if new_drops:
                                for drops_ch_id in _channel_ids(pairing, "drops"):
                                    ch = self.get_channel(drops_ch_id)
                                    if ch is None:
                                        try:
                                            ch = await self.fetch_channel(drops_ch_id)
                                        except Exception:
                                            ch = None
                                    if ch:
                                        for drop in new_drops[-10:]:
                                            game = drop.get("game", "Unknown")
                                            drop_name = drop.get("drop", "")
                                            reward = drop.get("reward") or drop_name or "Unknown"
                                            image_url = drop.get("image_url")
                                            embed = discord.Embed(title="🎁 Drop Claimed!", color=COLOR_TWITCH)
                                            embed.add_field(name="Game", value=game, inline=False)
                                            if drop_name and drop_name != reward:
                                                embed.add_field(name="Drop", value=drop_name, inline=False)
                                            embed.add_field(name="Reward", value=f"**{reward}**", inline=False)
                                            if image_url:
                                                embed.set_thumbnail(url=image_url)
                                            footer = get_footer_text(pairing)
                                            embed.set_footer(text=footer)
                                            embed.timestamp = datetime.now(timezone.utc)
                                            await ch.send(view=v2(embed))
                                        log.info("Drops notification sent to %s (%d new drops)", drops_ch_id, len(new_drops))
                                    else:
                                        log.warning("Drops channel %s not found for user %s/%s", drops_ch_id, user_id, pairing_name)
                            if history:
                                self.users_data[user_id][pairing_name]["last_drop_timestamp"] = history[0].get("timestamp", last_ts)
                            self.users_data[user_id][pairing_name]["last_drop_count"] = drop_count
                            if new_drops or last_ts is None:
                                save_pairings(self.users_data)

                        # Channel points tracking
                        try:
                            idle = await api_get(session, pairing["url"], pairing["token"], "/api/idle-watch/status")
                            watching_channel = idle.get("watching")
                            if watching_channel:
                                cp_data = await api_get(session, pairing["url"], pairing["token"], f"/api/channel-points/{watching_channel}")
                                cp_balance = cp_data.get("balance", 0)
                                last_cp = pairing.get("last_cp", {})
                                prev_balance = last_cp.get(watching_channel)

                                # last_notified_cp: balance at time of last notification (not last poll)
                                last_notified = pairing.get("last_notified_cp", {}).get(watching_channel, prev_balance)

                                if prev_balance is not None and cp_balance > prev_balance:
                                    gained_this_poll = cp_balance - prev_balance
                                    log.info("CP gain for %s/%s on %s: +%d (prev=%d now=%d)", user_id, pairing_name, watching_channel, gained_this_poll, prev_balance, cp_balance)

                                    # Check if a chest was claimed since last notification
                                    last_chest = cp_data.get("last_chest", {})
                                    last_chest_ts = last_chest.get("ts", "")
                                    chest_bonus = last_chest.get("bonus", 0)
                                    last_seen_chest_ts = pairing.get("last_cp_meta", {}).get(watching_channel, {}).get("chest_ts", "")
                                    chest_new = (chest_bonus > 0 and last_chest_ts and last_chest_ts != last_seen_chest_ts)

                                    if chest_new:
                                        # Total since last notification = chest + all watch points since then
                                        total_since_notify = cp_balance - (last_notified or cp_balance - gained_this_poll)
                                        watch_pts = max(0, total_since_notify - chest_bonus)
                                        if watch_pts > 0:
                                            desc = (
                                                f"🎁 **Bonus Chest: +{chest_bonus:,} pts** on **{watching_channel}**\n"
                                                f"📺 From watching: +{watch_pts:,} pts\n"
                                                f"Balance: **{cp_balance:,} pts**"
                                            )
                                        else:
                                            desc = (
                                                f"🎁 **Bonus Chest: +{chest_bonus:,} pts** on **{watching_channel}**\n"
                                                f"Balance: **{cp_balance:,} pts**"
                                            )
                                        notify = True
                                    elif gained_this_poll >= 25:
                                        desc = (
                                            f"📺 **+{gained_this_poll:,} pts** from watching **{watching_channel}**\n"
                                            f"Balance: **{cp_balance:,} pts**"
                                        )
                                        notify = True
                                    else:
                                        notify = False

                                    if notify:
                                        for pts_ch_id in _channel_ids(pairing, "points"):
                                            pts_ch = self.get_channel(pts_ch_id)
                                            if pts_ch is None:
                                                try:
                                                    pts_ch = await self.fetch_channel(pts_ch_id)
                                                except Exception as fe:
                                                    log.warning("Could not fetch points channel %s: %s", pts_ch_id, fe)
                                                    pts_ch = None
                                            if pts_ch:
                                                embed = discord.Embed(
                                                    title="💰 Channel Points",
                                                    description=desc,
                                                    color=COLOR_TWITCH,
                                                )
                                                make_footer(embed, pairing)
                                                await pts_ch.send(view=v2(embed))
                                                log.info("CP notification sent to channel %s", pts_ch_id)
                                            else:
                                                log.warning("Points channel %s not found for user %s/%s", pts_ch_id, user_id, pairing_name)

                                        # Update last_notified_cp so next chest diff is calculated correctly
                                        self.users_data[user_id][pairing_name].setdefault("last_notified_cp", {})[watching_channel] = cp_balance
                                        if chest_new:
                                            self.users_data[user_id][pairing_name].setdefault("last_cp_meta", {}).setdefault(watching_channel, {})["chest_ts"] = last_chest_ts
                                        save_pairings(self.users_data)

                                # Track today's earned CP (reset on date change)
                                from zoneinfo import ZoneInfo as _ZI
                                today_str_cp = datetime.now(_ZI("Europe/Vienna")).strftime("%Y-%m-%d")
                                if pairing.get("cp_today_date") != today_str_cp:
                                    self.users_data[user_id][pairing_name]["cp_today"] = 0
                                    self.users_data[user_id][pairing_name]["cp_today_date"] = today_str_cp
                                if prev_balance is not None and cp_balance > prev_balance:
                                    delta = cp_balance - prev_balance
                                    new_cp_today = pairing.get("cp_today", 0) + delta
                                    self.users_data[user_id][pairing_name]["cp_today"] = new_cp_today
                                    new_cp_total = pairing.get("cp_total_earned", 0) + delta
                                    self.users_data[user_id][pairing_name]["cp_total_earned"] = new_cp_total
                                    try:
                                        await api_post(session, pairing["url"], pairing["token"], "/api/daily-points", {"total": new_cp_today})
                                    except Exception:
                                        pass

                                self.users_data[user_id][pairing_name].setdefault("last_cp", {})[watching_channel] = cp_balance
                                save_pairings(self.users_data)
                        except Exception as e:
                            log.debug("CP tracking error for %s/%s: %s", user_id, pairing_name, e)

                        # Poll prediction results → send to "bets" channel
                        try:
                            pred_data = await api_get(session, pairing["url"], pairing["token"], "/api/predictions")
                            preds = pred_data.get("predictions", []) if isinstance(pred_data, dict) else []
                            seen_ids: set = set(pairing.get("seen_pred_ids", []))
                            new_seen: list[str] = []
                            for pred in preds:
                                eid = pred.get("event_id", "")
                                if not eid or eid in seen_ids:
                                    continue
                                result = pred.get("result", "PENDING")
                                if result not in ("WIN", "LOSE"):
                                    continue
                                new_seen.append(eid)
                                for bets_ch_id in _channel_ids(pairing, "bets"):
                                    bets_ch = self.get_channel(bets_ch_id)
                                    if bets_ch is None:
                                        try:
                                            bets_ch = await self.fetch_channel(bets_ch_id)
                                        except Exception:
                                            bets_ch = None
                                    if bets_ch:
                                        color = 0x00b368 if result == "WIN" else 0xeb4a4a
                                        pts_won = pred.get("points_won", 0)
                                        pts_bet = pred.get("points_bet", 0)
                                        embed = discord.Embed(
                                            title=f"{'✅ Win' if result == 'WIN' else '❌ Lose'} — Prediction",
                                            color=color,
                                        )
                                        embed.add_field(name="Channel", value=pred.get("channel", "?"), inline=True)
                                        embed.add_field(name="Prediction", value=pred.get("title", "?")[:100], inline=False)
                                        profit = pts_won - pts_bet if result == "WIN" else -pts_bet
                                        embed.add_field(name="Bet", value=f"{pts_bet:,} pts on {pred.get('outcome_chosen','?')}", inline=True)
                                        embed.add_field(name="Profit", value=f"+{profit:,} pts" if result == "WIN" else f"−{pts_bet:,} pts", inline=True)
                                        make_footer(embed, pairing)
                                        await bets_ch.send(view=v2(embed))
                            if new_seen:
                                all_seen = list(seen_ids | set(new_seen))
                                self.users_data[user_id][pairing_name]["seen_pred_ids"] = all_seen[-500:]
                                save_pairings(self.users_data)
                        except Exception as e:
                            log.debug("Prediction poll error for %s/%s: %s", user_id, pairing_name, e)

                        # Poll campaigns ending soon → send to "campaigns" channel
                        try:
                            camp_data = await api_get(session, pairing["url"], pairing["token"], "/api/campaigns")
                            campaigns_list = camp_data.get("campaigns", []) if isinstance(camp_data, dict) else []
                            # Only alert for user's wanted games
                            try:
                                wanted_resp = await api_get(session, pairing["url"], pairing["token"], "/api/wanted-items")
                                wanted_names: set[str] = {
                                    g.get("game_name", "").lower()
                                    for g in (wanted_resp.get("wanted_items", []) if isinstance(wanted_resp, dict) else [])
                                }
                            except Exception:
                                wanted_names = set()
                            alerted_camps: set = set(pairing.get("alerted_campaign_ids", []))
                            new_alerted: list[str] = []
                            now_ts = datetime.now(timezone.utc)
                            for camp in campaigns_list:
                                cid = camp.get("id", "")
                                if not cid or cid in alerted_camps or camp.get("expired"):
                                    continue
                                # Skip campaigns for games not in the user's wanted list
                                if wanted_names:
                                    camp_game = (camp.get("game_name") or camp.get("game", "")).lower()
                                    if camp_game not in wanted_names:
                                        continue
                                ends_at_str = camp.get("ends_at", "")
                                if not ends_at_str:
                                    continue
                                try:
                                    ends_at = datetime.fromisoformat(ends_at_str.replace("Z", "+00:00"))
                                    hours_left = (ends_at - now_ts).total_seconds() / 3600
                                    if hours_left > 24 or hours_left < 0:
                                        continue
                                except Exception:
                                    continue
                                remaining_drops = sum(1 for d in camp.get("drops", []) if not d.get("is_claimed"))
                                if remaining_drops == 0:
                                    continue
                                new_alerted.append(cid)
                                for camp_ch_id in _channel_ids(pairing, "campaigns"):
                                    camp_ch = self.get_channel(camp_ch_id)
                                    if camp_ch is None:
                                        try:
                                            camp_ch = await self.fetch_channel(camp_ch_id)
                                        except Exception:
                                            camp_ch = None
                                    if camp_ch:
                                        embed = discord.Embed(
                                            title="⏰ Campaign Ending Soon",
                                            description=f"**{camp.get('name', '?')}** ends in ~{int(hours_left)}h",
                                            color=0xFF4500,
                                        )
                                        embed.add_field(name="Game", value=camp.get("game_name") or camp.get("game", "?"), inline=True)
                                        embed.add_field(name="Unclaimed Drops", value=str(remaining_drops), inline=True)
                                        make_footer(embed, pairing)
                                        await camp_ch.send(view=v2(embed))
                            if new_alerted:
                                all_alerted = list(alerted_camps | set(new_alerted))
                                self.users_data[user_id][pairing_name]["alerted_campaign_ids"] = all_alerted[-200:]
                                save_pairings(self.users_data)
                        except Exception as e:
                            log.debug("Campaign alert poll error for %s/%s: %s", user_id, pairing_name, e)

                        # Get paused state for state key
                        try:
                            status_data = await api_get(session, pairing["url"], pairing["token"], "/api/status")
                            paused = status_data.get("paused", False)
                        except Exception:
                            pass

                        # Update live dashboard embed only when state changed
                        dashboard = pairing.get("dashboard_embed")
                        if dashboard:
                            pred_count = len(pairing.get("seen_pred_ids", []))
                            state_key = f"{paused}|{watching_channel}|{cp_balance}|{drop_count}|{pred_count}"
                            last_state = pairing.get("last_embed_state", "")
                            if state_key != last_state:
                                ch = self.get_channel(int(dashboard["channel_id"]))
                                if ch:
                                    try:
                                        msg = await ch.fetch_message(int(dashboard["message_id"]))
                                        new_embed = await build_dashboard_embed(session, pairing["url"], pairing["token"], pairing)
                                        view = DashboardView(int(user_id), self, pairing_name)
                                        await msg.edit(view=v2(new_embed, view))
                                        self.users_data[user_id][pairing_name]["last_embed_state"] = state_key
                                        save_pairings(self.users_data)
                                    except discord.NotFound:
                                        self.users_data[user_id][pairing_name].pop("dashboard_embed", None)
                                        save_pairings(self.users_data)
                                    except Exception as e:
                                        log.debug("Dashboard embed update error: %s", e)

                    except Exception as e:
                        log.debug("Poll error for user %s/%s: %s", user_id, pairing_name, e)

            # Update live public stats embeds every 30 minutes
            import time as _time
            now = _time.monotonic()
            if self._live_stats_messages and (now - self._live_stats_last_update) >= 1800:
                async with aiohttp.ClientSession() as s2:
                    stats_view = await self._build_global_stats(s2)
                for ch_id, msg_id in list(self._live_stats_messages.items()):
                    ch = self.get_channel(ch_id)
                    if ch is None:
                        try:
                            ch = await self.fetch_channel(ch_id)
                        except Exception:
                            ch = None
                    if ch:
                        try:
                            msg = await ch.fetch_message(msg_id)
                            try:
                                await msg.edit(view=stats_view)
                            except discord.HTTPException:
                                # an old embed message can't become a Components V2 one: replace it
                                new_msg = await ch.send(view=stats_view)
                                await msg.delete()
                                self._live_stats_messages[ch_id] = new_msg.id
                                save_live_stats(self._live_stats_messages)
                        except discord.NotFound:
                            self._live_stats_messages.pop(ch_id, None)
                            save_live_stats(self._live_stats_messages)
                        except Exception as e:
                            log.warning("Live stats update failed in %s: %s", ch_id, e)
                self._live_stats_last_update = now

    @poll_task.before_loop
    async def before_poll(self):
        await self.wait_until_ready()


client = TwitchDropsBot()


def not_linked_embed() -> discord.Embed:
    return error_embed("❌ No dashboard linked. Use `/link <url> <code>` to connect.")


def register_commands(bot: TwitchDropsBot):

    async def name_autocomplete(interaction: discord.Interaction, current: str):
        uid = str(interaction.user.id)
        names = list(bot.users_data.get(uid, {}).keys())
        if not names:
            names = ["default"]
        return [
            app_commands.Choice(name=n, value=n)
            for n in names if current.lower() in n.lower()
        ][:25]

    async def name_autocomplete_with_all(interaction: discord.Interaction, current: str):
        uid = str(interaction.user.id)
        names = list(bot.users_data.get(uid, {}).keys())
        if not names:
            names = ["default"]
        options = (["all"] + names) if len(names) > 1 else names
        return [
            app_commands.Choice(name=n, value=n)
            for n in options if current.lower() in n.lower()
        ][:25]

    @bot.tree.command(name="link", description="Link your TwitchDropsMiner dashboard")
    @app_commands.describe(
        code="Pairing code from your dashboard (Connect Discord)",
        url="Dashboard URL (only for dashboards with a public URL)",
        name="Instance name (default: 'default')",
    )
    async def cmd_link(interaction: discord.Interaction, code: str, url: str | None = None, name: str = "default"):
        await interaction.response.defer(ephemeral=True)
        if relay_link_code(bot.users_data, str(interaction.user.id), code, name):
            log.info("User %s linked relay instance '%s'", interaction.user.id, name)
            label = f"instance `{name}` " if name != "default" else ""
            await interaction.followup.send(view=v2(success_embed(f"✅ Connected {label}to your dashboard.\n\n`/dashboard` and `/setchannel` work now.")), ephemeral=True)
            return
        if not url:
            await interaction.followup.send(view=v2(error_embed("❌ Code not found or expired. Click Connect Discord in your dashboard again.")), ephemeral=True)
            return
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{url.rstrip('/')}/api/pair/claim",
                    json={"code": code},
                    timeout=aiohttp.ClientTimeout(total=10),
                ) as resp:
                    resp.raise_for_status()
                    data = await resp.json()

            token = data.get("token")
            if not token:
                await interaction.followup.send(view=v2(error_embed("❌ No token received. Is the code correct?")), ephemeral=True)
                return

            uid = str(interaction.user.id)
            if uid not in bot.users_data:
                bot.users_data[uid] = {}
            bot.users_data[uid][name] = {
                "url": url.rstrip("/"),
                "token": token,
                "last_drop_count": 0,
                "last_drop_timestamp": None,
                "channels": {"drops": None, "logs": None, "points": None, "bets": None, "campaigns": None},
            }
            save_pairings(bot.users_data)
            log.info("User %s linked instance '%s' to %s", uid, name, url)
            label = f"instance `{name}` " if name != "default" else ""

            # Check if Account 2 is available at /acc2/
            acc2_note = ""
            base = url.rstrip("/")
            already_linked_acc2 = any(
                p.get("url", "").rstrip("/") == f"{base}/acc2"
                for p in bot.users_data.get(uid, {}).values()
            )
            if not already_linked_acc2:
                try:
                    async with aiohttp.ClientSession() as s2:
                        async with s2.get(f"{base}/acc2/api/instance", timeout=aiohttp.ClientTimeout(total=3)) as r2:
                            if r2.status == 200:
                                inst2 = await r2.json()
                                acc2_login = inst2.get("login", "Account 2")
                                acc2_note = (
                                    f"\n\n**Account 2 detected** (`{acc2_login}` at `{base}/acc2`)\n"
                                    f"Link it separately: `/link {base}/acc2 <code> acc2`"
                                )
                except Exception:
                    pass

            await interaction.followup.send(view=v2(success_embed(f"✅ Connected {label}to `{url}`\n\nUse `/dashboard` to post a live stats embed with control buttons.{acc2_note}")), ephemeral=True)
        except aiohttp.ClientError:
            await interaction.followup.send(view=v2(error_embed("❌ Dashboard unreachable. Is the URL correct?")), ephemeral=True)
        except Exception as e:
            log.error("Link error: %s", e)
            await interaction.followup.send(view=v2(error_embed(f"❌ Error connecting: {e}")), ephemeral=True)

    @bot.tree.command(name="unlink", description="Unlink your dashboard")
    @app_commands.describe(name="Instance name to unlink (default: 'default')")
    @app_commands.autocomplete(name=name_autocomplete)
    async def cmd_unlink(interaction: discord.Interaction, name: str = "default"):
        uid = str(interaction.user.id)
        if uid not in bot.users_data or name not in bot.users_data[uid]:
            await interaction.response.send_message(view=v2(error_embed(f"❌ No instance `{name}` linked.")), ephemeral=True)
            return
        old_url = str(bot.users_data[uid][name].get("url", ""))
        if old_url.startswith("relay://"):
            RELAY.pop(old_url[8:], None)
        del bot.users_data[uid][name]
        if not bot.users_data[uid]:
            del bot.users_data[uid]
        save_pairings(bot.users_data)
        label = f"instance `{name}`" if name != "default" else "dashboard"
        await interaction.response.send_message(view=v2(success_embed(f"{label.capitalize()} unlinked.")), ephemeral=True)

    @bot.tree.command(name="setchannel", description="Set notification channel for drops, points, bets or campaigns")
    @app_commands.describe(
        type="What to post here",
        name="Instance name — use 'all' to set for all linked accounts",
    )
    @app_commands.choices(type=[
        app_commands.Choice(name="drops", value="drops"),
        app_commands.Choice(name="points", value="points"),
        app_commands.Choice(name="bets", value="bets"),
        app_commands.Choice(name="campaigns", value="campaigns"),
    ])
    @app_commands.autocomplete(name=name_autocomplete_with_all)
    async def cmd_setchannel(interaction: discord.Interaction, type: str, name: str = "all"):
        uid = str(interaction.user.id)
        channel_id = interaction.channel_id
        channel_name = interaction.channel.name if interaction.channel else str(channel_id)
        guild_name = interaction.guild.name if interaction.guild else ""
        new_entry = {"id": channel_id, "name": channel_name, "guild": guild_name}

        labels = {
            "drops": "Drop notifications",
            "points": "Channel Points notifications",
            "bets": "Prediction (bet) results",
            "campaigns": "Campaign ending soon alerts",
        }
        label = labels.get(type, type.capitalize())

        target_names = list(bot.users_data.get(uid, {}).keys()) if name == "all" else [name]
        if not target_names:
            await interaction.response.send_message(view=v2(not_linked_embed()), ephemeral=True)
            return

        updated = []
        for inst_name in target_names:
            pairing = get_user_pairing(bot.users_data, interaction.user.id, inst_name)
            if not pairing:
                continue
            channels = bot.users_data[uid][inst_name].setdefault("channels", {})
            existing = channels.get(type)
            if existing is None:
                channel_list = []
            elif isinstance(existing, list):
                channel_list = existing
            else:
                channel_list = [existing]
            existing_ids = [int(e["id"]) if isinstance(e, dict) else int(e) for e in channel_list if e]
            if channel_id not in existing_ids:
                channel_list.append(new_entry)
            channels[type] = channel_list
            updated.append(inst_name)

        if not updated:
            await interaction.response.send_message(view=v2(not_linked_embed()), ephemeral=True)
            return

        save_pairings(bot.users_data)
        if len(updated) > 1:
            instances_str = ", ".join(f"`{n}`" for n in updated)
            await interaction.response.send_message(
                view=v2(success_embed(f"✅ {label} will be posted in <#{channel_id}> for all instances: {instances_str}")),
                ephemeral=True,
            )
        else:
            await interaction.response.send_message(
                view=v2(success_embed(f"✅ {label} will now be posted in <#{channel_id}>.")),
                ephemeral=True,
            )

    @bot.tree.command(name="unsetchannel", description="Remove notification channel (this channel or all channels for a type)")
    @app_commands.describe(
        type="Which notification type to remove",
        name="Instance name — use 'all' for all linked accounts",
    )
    @app_commands.choices(type=[
        app_commands.Choice(name="drops", value="drops"),
        app_commands.Choice(name="points", value="points"),
        app_commands.Choice(name="bets", value="bets"),
        app_commands.Choice(name="campaigns", value="campaigns"),
        app_commands.Choice(name="all types", value="all"),
    ])
    @app_commands.autocomplete(name=name_autocomplete_with_all)
    async def cmd_unsetchannel(interaction: discord.Interaction, type: str, name: str = "all"):
        uid = str(interaction.user.id)
        target_names = list(bot.users_data.get(uid, {}).keys()) if name == "all" else [name]
        if not target_names:
            await interaction.response.send_message(view=v2(not_linked_embed()), ephemeral=True)
            return

        types_to_clear = ["drops", "points", "bets", "campaigns"] if type == "all" else [type]
        cleared = []
        for inst_name in target_names:
            pairing = get_user_pairing(bot.users_data, interaction.user.id, inst_name)
            if not pairing:
                continue
            channels = bot.users_data[uid][inst_name].setdefault("channels", {})
            for t in types_to_clear:
                if channels.get(t):
                    channels[t] = None
            cleared.append(inst_name)

        if not cleared:
            await interaction.response.send_message(view=v2(not_linked_embed()), ephemeral=True)
            return

        save_pairings(bot.users_data)
        type_str = "all types" if type == "all" else type
        inst_str = ", ".join(f"`{n}`" for n in cleared)
        await interaction.response.send_message(
            view=v2(success_embed(f"✅ Cleared **{type_str}** notification channels for {inst_str}.")),
            ephemeral=True,
        )

    @bot.tree.command(name="dashboard", description="Post a live-updating stats embed with control buttons")
    @app_commands.describe(name="Instance name (default: 'default')")
    @app_commands.autocomplete(name=name_autocomplete)
    async def cmd_dashboard(interaction: discord.Interaction, name: str = "default"):
        await interaction.response.defer()
        uid = str(interaction.user.id)
        pairing = get_user_pairing(bot.users_data, interaction.user.id, name)
        if not pairing:
            await interaction.followup.send(view=v2(not_linked_embed()), ephemeral=True)
            return
        try:
            async with aiohttp.ClientSession() as session:
                embed = await build_dashboard_embed(session, pairing["url"], pairing["token"], pairing)

            view = DashboardView(interaction.user.id, bot, name)
            msg = await interaction.followup.send(view=v2(embed, view))

            bot.users_data[uid][name]["dashboard_embed"] = {
                "channel_id": str(interaction.channel_id),
                "message_id": str(msg.id),
            }
            save_pairings(bot.users_data)
        except aiohttp.ClientError:
            await interaction.followup.send(view=v2(error_embed("❌ Dashboard unreachable. Still connected?")))
        except Exception as e:
            log.error("Dashboard command error: %s", e)
            await interaction.followup.send(view=v2(error_embed(f"❌ Error: {e}")))


    DEV_USER_ID = 774679828594163802

    class DevPanelView(discord.ui.View):
        def __init__(self):
            super().__init__(timeout=None)

        @discord.ui.button(label="Post Live Stats Here", style=discord.ButtonStyle.primary, emoji="📊")
        async def post_stats(self, interaction: discord.Interaction, button: discord.ui.Button):
            if interaction.user.id != DEV_USER_ID:
                await interaction.response.send_message("❌ Dev only.", ephemeral=True)
                return
            await interaction.response.defer(ephemeral=True)
            stats_view = await bot._build_global_stats(fetch=False)
            msg = await interaction.channel.send(view=stats_view)
            bot._live_stats_messages[interaction.channel_id] = msg.id
            save_live_stats(bot._live_stats_messages)
            await interaction.followup.send("✅ Live stats posted — auto-updates every 30 min.", ephemeral=True)

        @discord.ui.button(label="Refresh", style=discord.ButtonStyle.secondary, emoji="🔄")
        async def refresh_stats(self, interaction: discord.Interaction, button: discord.ui.Button):
            if interaction.user.id != DEV_USER_ID:
                await interaction.response.send_message("❌ Dev only.", ephemeral=True)
                return
            await interaction.response.defer()
            stats_view = await bot._build_global_stats(extra=self, fetch=False)
            await interaction.message.edit(view=stats_view)

    @bot.tree.command(name="devpanel", description="Developer panel — restricted")
    async def cmd_devpanel(interaction: discord.Interaction):
        if interaction.user.id != DEV_USER_ID:
            await interaction.response.send_message(view=v2(error_embed("❌ Access denied.")), ephemeral=True)
            return
        await interaction.response.defer(ephemeral=True)
        stats_view = await bot._build_global_stats(extra=DevPanelView(), fetch=False)
        await interaction.followup.send(view=stats_view, ephemeral=True)


if __name__ == "__main__":
    client.run(BOT_TOKEN)
