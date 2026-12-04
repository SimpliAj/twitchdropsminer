from __future__ import annotations

import asyncio
import contextlib
import json as _json
import logging
import time
import uuid
from typing import TYPE_CHECKING

from src.config import DATA_DIR, GQL_OPERATIONS
from src.utils import task_wrapper


if TYPE_CHECKING:
    from src.core.client import Twitch

logger = logging.getLogger("TwitchDrops")

VALUE_MIN_VOTERS = 10  # below this the vote split says nothing
VALUE_MIN_PAYOUT = 1.3  # favourites paying less lost money in the bet history
VALUE_MIN_EDGE = 0.10  # expected gain per point staked, after the vote-share estimate
VALUE_KELLY_SHARE = 0.25  # quarter Kelly: the estimate is rough, so stake a quarter of the "ideal"
MAX_HISTORY = 500
MAX_KEPT_TOPICS = 5  # extra Predictions topics held for open bets, so they can't crowd out watching


def _get_predictions_file():
    try:
        _wc = DATA_DIR / "web_config.json"
        cfg = _json.loads(_wc.read_text()) if _wc.exists() else {}
        account = cfg.get("active_account")
        if account:
            d = DATA_DIR / "accounts" / account
            d.mkdir(parents=True, exist_ok=True)
            return d / "predictions_history.json"
    except Exception:
        pass
    return DATA_DIR / "predictions_history.json"

def _get_overrides_file():
    return DATA_DIR / "streamer_overrides.json"

def _load_overrides() -> dict:
    p = _get_overrides_file()
    try:
        return _json.loads(p.read_text()) if p.exists() else {}
    except Exception:
        return {}


STALE_PENDING_HOURS = 24


def _flip_pending_matching(hist: list, predicate) -> bool:
    """Flips PENDING entries matching predicate to UNKNOWN in place. Returns True if any changed."""
    changed = False
    for entry in hist:
        if entry.get("result") == "PENDING" and predicate(entry):
            entry["result"] = "UNKNOWN"
            changed = True
    return changed


def sweep_stale_pending_by_age(hist: list, max_age_hours: float = STALE_PENDING_HOURS) -> bool:
    """Flips PENDING entries older than max_age_hours to UNKNOWN in place. Returns True if any changed."""
    from datetime import datetime, timezone
    cutoff = datetime.now(timezone.utc).timestamp() - max_age_hours * 3600

    def _is_stale(entry: dict) -> bool:
        try:
            return datetime.fromisoformat(entry["ts"]).timestamp() < cutoff
        except Exception:
            return False

    return _flip_pending_matching(hist, _is_stale)


class PredictionService:
    def __init__(self, twitch: Twitch):
        self._twitch = twitch
        self._pending: dict[str, asyncio.Task] = {}  # event_id -> bet task
        self._active_events: dict[str, dict] = {}    # event_id -> event data
        self._awaiting: dict[str, tuple] = {}        # event_id -> (channel, deadline) for placed bets without a result

    def _get_channel_settings(self, channel_login: str) -> dict:
        overrides = _load_overrides().get(channel_login.lower(), {})
        s = self._twitch.settings
        ch = channel_login.lower()
        ui_strategy = s.channel_strategies.get(ch) if hasattr(s, "channel_strategies") else None
        return {
            "make_predictions": overrides.get("make_predictions", s.make_predictions),
            "bet_strategy": overrides.get("bet_strategy", ui_strategy or s.bet_strategy),
            "bet_percentage": overrides.get("bet_percentage", s.bet_percentage),
            "bet_max_points": overrides.get("bet_max_points", s.bet_max_points),
            "bet_minimum_points": overrides.get("bet_minimum_points", s.bet_minimum_points),
            "bet_percentage_gap": overrides.get("bet_percentage_gap", s.bet_percentage_gap),
            "bet_delay_seconds": overrides.get("bet_delay_seconds", s.bet_delay_seconds),
        }

    def _choose_outcome(
        self, outcomes: list[dict], cfg: dict, channel_name: str = ""
    ) -> tuple[dict | None, dict | None]:
        if len(outcomes) < 2:
            return None, None
        strategy = cfg["bet_strategy"].upper()

        def points(o): return o.get("total_points", 0) or 0
        def users(o): return o.get("total_users", 0) or 0
        # an outcome nobody backed has no odds (0), not infinite ones
        def odds(o): return sum(points(x) for x in outcomes) / points(o) if points(o) else 0

        if strategy == "VALUE":
            return self._choose_value(outcomes, channel_name)
        if strategy == "MOST_VOTED":
            key = users
        elif strategy == "HIGH_ODDS":
            key = odds
        elif strategy == "PERCENTAGE":
            key = points
        else:  # SMART
            total = sum(users(o) for o in outcomes)
            if not total:
                return None, None
            sorted_by_users = sorted(outcomes, key=users, reverse=True)
            top, second = sorted_by_users[0], sorted_by_users[1]
            top_pct = users(top) / total * 100
            second_pct = users(second) / total * 100
            gap = abs(top_pct - second_pct)
            threshold = cfg["bet_percentage_gap"]
            diag = {
                "top_pct": round(top_pct, 1),
                "second_pct": round(second_pct, 1),
                "gap": round(gap, 1),
            }
            if gap < threshold:
                logger.info(
                    f"Prediction on {channel_name}: top={top_pct:.1f}% second={second_pct:.1f}% "
                    f"gap={gap:.1f}% (threshold {threshold}%) -> SKIPPED, gap too small"
                )
                return None, diag  # too close, skip
            logger.info(
                f"Prediction on {channel_name}: top={top_pct:.1f}% second={second_pct:.1f}% "
                f"gap={gap:.1f}% (threshold {threshold}%) -> BET on '{top.get('title', '')}'"
            )
            return top, diag
        best = max(outcomes, key=key)
        return (best if key(best) > 0 else None), None  # no votes/points yet: nothing to go on

    def _choose_value(self, outcomes: list[dict], channel_name: str) -> tuple[dict | None, dict | None]:
        """Bet only where the payout beats what the crowd's vote split says the chance is.

        Voters (people) estimate the chance, wagered points set the payout. Favourites that pay
        1.1-1.3x win often but lose money overall (seen in the bet history), so a bet needs a
        real edge and a payout of at least VALUE_MIN_PAYOUT. The stake grows with the edge.
        """
        total_users = sum(o.get("total_users", 0) or 0 for o in outcomes)
        total_points = sum(o.get("total_points", 0) or 0 for o in outcomes)
        if total_users < VALUE_MIN_VOTERS or not total_points:
            logger.info(f"Prediction on {channel_name}: {total_users} voters, too few for VALUE -> SKIPPED")
            return None, None
        best, best_ev, best_kelly, best_payout = None, 0.0, 0.0, 0.0
        for o in outcomes:
            pts = o.get("total_points", 0) or 0
            if not pts:
                continue
            chance = ((o.get("total_users", 0) or 0) + 1) / (total_users + len(outcomes))  # smoothed vote share
            payout = total_points / pts  # returned per point staked, stake included
            ev = chance * payout - 1
            if payout >= VALUE_MIN_PAYOUT and ev >= VALUE_MIN_EDGE and ev > best_ev:
                best, best_ev, best_payout = o, ev, payout
                best_kelly = ev / (payout - 1)
        if best is None:
            logger.info(f"Prediction on {channel_name}: no outcome pays enough for its chance -> SKIPPED")
            return None, None
        logger.info(
            f"Prediction on {channel_name}: VALUE bet on '{best.get('title', '')}' "
            f"(payout {best_payout:.2f}x, edge {best_ev * 100:.0f}%)"
        )
        return best, {"edge": round(best_ev, 3), "stake_fraction": best_kelly * VALUE_KELLY_SHARE}

    def _calc_amount(self, balance: int, cfg: dict, diag: dict | None = None) -> int:
        if diag and "stake_fraction" in diag:  # VALUE: stake follows the edge, capped by the max bet
            amount = min(int(balance * diag["stake_fraction"]), cfg["bet_max_points"])
            return amount if 10 <= amount <= balance else 0
        amount = int(balance * cfg["bet_percentage"] / 100)
        amount = min(amount, cfg["bet_max_points"])
        amount = max(amount, 10)  # Twitch minimum is 10 channel points
        return amount if amount <= balance else 0

    @task_wrapper
    async def process_prediction(self, channel_id: int, message: dict) -> None:
        # self._twitch.channels only ever holds drop-farming candidates (populated
        # by State.CHANNELS_FETCH from campaign data) — idle-watched channels are
        # fetched separately (_fetch_idle_channel_by_login) and never added there.
        # Every real Prediction event for a pure idle channel looked up channel_id
        # here, got None, and returned before any log line was ever written —
        # betting only ever worked while a channel happened to also be actively
        # drop-farmed. Root-caused from a user's Discord log report (2026-07-25).
        channel = self._twitch.channels.get(channel_id)
        if not channel:
            channel = next(
                (ch for ch in self._twitch._idle_channels_set if ch.id == channel_id), None
            )
        if not channel:
            # channel was left after betting; its topic is kept subscribed for the result
            channel = next((ch for ch, _d in self._awaiting.values() if ch.id == channel_id), None)
        if not channel:
            return
        # Overrides/whitelist are keyed by the Twitch login (always ASCII,
        # what users type in the UI), but channel.name prefers the display
        # name — which for e.g. Cyrillic streamers differs entirely from the
        # login. Matching against channel.name silently excluded every such
        # channel from predictions (whitelist/override never matched).
        cfg = self._get_channel_settings(channel._login)
        whitelist = [c.lower() for c in self._twitch.settings.prediction_channels]

        event = message.get("data", {}).get("event", {})
        msg_type = message.get("type", "")

        if msg_type == "event-created":
            # Every early-return below used to produce zero log output, making
            # "no real Prediction ever ran on this channel" indistinguishable
            # from "one ran but got filtered out" when reading a user's log —
            # surfaced diagnosing a Discord bug report (2026-07-25) where we
            # couldn't tell which case we were looking at.
            skip_reason = None
            if not self._twitch.settings.make_predictions:
                skip_reason = "Auto-Bet disabled globally"
            elif not cfg["make_predictions"]:
                skip_reason = "disabled via per-channel override"
            elif whitelist and channel._login.lower() not in whitelist:
                skip_reason = "channel not in prediction whitelist"
            if skip_reason:
                logger.info(
                    f"Prediction '{event.get('title')}' seen on {channel.name} but skipped ({skip_reason})"
                )

        if not self._twitch.settings.make_predictions:
            return
        if not cfg["make_predictions"]:
            return
        if whitelist and channel._login.lower() not in whitelist:
            return

        event_id = event.get("id", "")

        if msg_type == "event-created":
            self._active_events[event_id] = event
            delay = self._effective_delay(event, cfg)
            if event_id not in self._pending:
                task = asyncio.create_task(
                    self._delayed_bet(event_id, channel, cfg, delay)
                )
                self._pending[event_id] = task
                logger.info(f"Prediction '{event.get('title')}' on {channel.name} — betting in {delay:.1f}s")

        elif msg_type == "event-updated":
            if event_id in self._active_events:
                self._active_events[event_id] = event
            # Twitch resolves predictions via event-updated with status RESOLVED (no separate event-ended)
            if event.get("status") in ("RESOLVED", "CANCELED"):
                if event_id in self._pending:
                    self._pending[event_id].cancel()
                    del self._pending[event_id]
                self._active_events.pop(event_id, None)
                await self._record_result(event_id, event, channel.name)

        elif msg_type in ("event-locked", "event-ended"):
            if event_id in self._pending:
                self._pending[event_id].cancel()
                del self._pending[event_id]
            self._active_events.pop(event_id, None)
            if msg_type == "event-ended":
                await self._record_result(event_id, event, channel.name)

    def _effective_delay(self, event: dict, cfg: dict) -> float:
        """
        Seconds to wait before betting: bet_delay_seconds BEFORE the lock
        (lock = created_at + prediction_window_seconds), so the vote shares the
        strategies read are close to final. Never later than a few seconds
        before the lock, which would lose the bet. Falls back to the configured
        delay counted from now when the window/created_at fields are missing.
        """
        from datetime import datetime, timezone
        window = event.get("prediction_window_seconds")
        created_at = event.get("created_at")
        if not window or not created_at:
            return float(cfg["bet_delay_seconds"])
        try:
            created = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
        except (ValueError, AttributeError):
            return float(cfg["bet_delay_seconds"])
        remaining = window - (datetime.now(timezone.utc) - created).total_seconds()
        return max(remaining - max(cfg["bet_delay_seconds"], 3), 0.5)

    async def _delayed_bet(self, event_id: str, channel, cfg: dict, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            logger.info(
                f"Prediction {event_id} on {channel.name}: bet cancelled — "
                f"event locked before the scheduled bet fired"
            )
            raise
        try:
            event = self._active_events.get(event_id)
            if not event:
                logger.info(
                    f"Prediction {event_id} on {channel.name}: event already "
                    f"resolved/locked by bet time, skipping"
                )
                return
            outcomes = event.get("outcomes", [])
            chosen, smart_diag = self._choose_outcome(outcomes, cfg, channel_name=channel.name)
            if not chosen:
                logger.info(f"Prediction {event_id}: no suitable outcome, skipping")
                return
            # Get current balance
            import json as _j

            from src.services.message_handlers import _get_points_file
            pfile = _get_points_file()
            try:
                pts = _j.loads(pfile.read_text()) if pfile.exists() else {}
                balance = pts.get(channel.name.lower(), 0)
            except Exception:
                balance = 0
            if balance < cfg["bet_minimum_points"]:
                logger.info(f"Prediction {event_id}: balance {balance} < minimum {cfg['bet_minimum_points']}, skipping")
                return
            amount = self._calc_amount(balance, cfg, smart_diag)
            if amount <= 0:
                return
            transaction_id = str(uuid.uuid4())
            try:
                await self._twitch.gql_request(
                    GQL_OPERATIONS["MakePrediction"].with_variables({
                        "input": {
                            "eventID": event_id,
                            "outcomeID": chosen["id"],
                            "points": amount,
                            "transactionID": transaction_id,
                        }
                    })
                )
                logger.info(f"Bet {amount} pts on '{chosen.get('title')}' for prediction '{event.get('title')}' on {channel.name}")
                # Record pending bet
                self._save_pending_bet(
                    event_id, channel.name, event, chosen, amount, cfg["bet_strategy"], smart_diag
                )
                self._awaiting[event_id] = (channel, time.time() + STALE_PENDING_HOURS * 3600)
            except Exception as e:
                logger.warning(f"MakePrediction GQL failed: {e}")
        finally:
            # process_prediction only ever pops _active_events/_pending when a
            # LATER event-updated/event-locked/event-ended message for this
            # same event_id arrives — but the miner constantly switches away
            # from channels to chase drops, dropping that channel's PubSub
            # subscription before a still-open prediction resolves. Every
            # early "skip" return above (and the resolved-bet path, previously
            # only popped _pending) left its event permanently in
            # _active_events with nothing left to ever clean it up — an
            # unbounded per-prediction leak that grows with uptime and
            # channel-hopping (reported as ~15GB after a day in Docker).
            # This task's own lifetime is a hard upper bound on how long its
            # entries should live, so clean up both here regardless of which
            # branch returned.
            self._pending.pop(event_id, None)
            self._active_events.pop(event_id, None)

    def _save_pending_bet(self, event_id, channel, event, outcome, amount, strategy, smart_diag=None):
        from datetime import datetime, timezone
        p = _get_predictions_file()
        try:
            hist = _json.loads(p.read_text()) if p.exists() else []
        except Exception:
            hist = []
        entry = {
            "event_id": event_id,
            "ts": datetime.now(timezone.utc).isoformat(),
            "channel": channel.lower(),
            "title": event.get("title", ""),
            "strategy": strategy,
            "outcome_chosen": outcome.get("title", ""),
            "outcome_id": outcome.get("id", ""),
            "points_bet": amount,
            "result": "PENDING",
            "points_won": 0,
        }
        if smart_diag:
            entry.update({k: smart_diag[k] for k in ("top_pct", "second_pct", "gap", "edge") if k in smart_diag})
        # the market at bet time, so strategies can be compared on losses too (payout incl. stake)
        total_points = sum(o.get("total_points", 0) or 0 for o in event.get("outcomes", []))
        total_users = sum(o.get("total_users", 0) or 0 for o in event.get("outcomes", []))
        entry["market"] = [
            {
                "id": o.get("id", ""),
                "users": o.get("total_users", 0) or 0,
                "points": o.get("total_points", 0) or 0,
            }
            for o in event.get("outcomes", [])
        ]
        if outcome.get("total_points"):
            entry["payout"] = round(total_points / outcome["total_points"], 3)
        entry["voters"] = total_users
        hist.append(entry)
        if len(hist) > MAX_HISTORY:
            hist = hist[-MAX_HISTORY:]
        with contextlib.suppress(Exception):
            p.write_text(_json.dumps(hist, indent=2))

    async def _record_result(self, event_id, event, channel_name):
        self._awaiting.pop(event_id, None)
        p = _get_predictions_file()
        try:
            hist = _json.loads(p.read_text()) if p.exists() else []
        except Exception:
            return
        winning_outcome_id = (
            event.get("winning_outcome_id")
            or event.get("data", {}).get("winning_outcome_id")
            or ""
        )
        if not winning_outcome_id:
            # fallback: look for badge version "1"
            for o in event.get("outcomes", []):
                if o.get("badge", {}).get("version") == "1":
                    winning_outcome_id = o.get("id", "")
                    break
        for entry in reversed(hist):
            if entry.get("event_id") == event_id and entry.get("result") in ("PENDING", "UNKNOWN"):
                if event.get("status") == "CANCELED":
                    entry["result"] = "REFUNDED"
                    entry["points_won"] = entry["points_bet"]  # Twitch returns the stake
                elif winning_outcome_id and entry.get("outcome_id") == winning_outcome_id:
                    entry["result"] = "WIN"
                    # Estimate winnings from odds
                    outcomes = event.get("outcomes", [])
                    total = sum(o.get("total_points", 0) for o in outcomes)
                    chosen_pts = next((o.get("total_points", 1) for o in outcomes if o["id"] == entry["outcome_id"]), 1)
                    odds = total / max(chosen_pts, 1)
                    entry["points_won"] = int(entry["points_bet"] * odds)
                else:
                    entry["result"] = "LOSE"
                    entry["points_won"] = 0
                # Notify frontend so daily-points counter can correct for bet refund on WIN
                with contextlib.suppress(Exception):
                    await self._twitch.gui._broadcaster.emit("prediction_result", {
                        "result": entry["result"],
                        "points_bet": entry["points_bet"],
                    })
                # Discord notification
                webhook = self._twitch.settings.discord_webhook_points
                if webhook:
                    refunded = entry["result"] == "REFUNDED"
                    color = 0x8991a6 if refunded else 0x00b368 if entry["result"] == "WIN" else 0xeb4a4a
                    label = "↩️ Refunded" if refunded else "✅ Win" if entry["result"] == "WIN" else "❌ Lose"
                    embed = {
                        "title": f"{label} — Prediction",
                        "color": color,
                        "fields": [
                            {"name": "Channel", "value": entry["channel"], "inline": True},
                            {"name": "Prediction", "value": entry["title"][:100], "inline": False},
                            {"name": "Bet", "value": f"{entry['points_bet']:,} pts on {entry['outcome_chosen']}", "inline": True},
                            {"name": "Profit", "value": f"+{entry['points_won'] - entry['points_bet']:,} pts" if entry["result"] == "WIN" else "0 pts" if refunded else f"−{entry['points_bet']:,} pts", "inline": True},
                        ],
                    }
                    import aiohttp
                    try:
                        async with aiohttp.ClientSession() as session:
                            await session.post(webhook, json={"embeds": [embed]}, timeout=aiohttp.ClientTimeout(total=10))
                    except Exception:
                        pass
                break
        with contextlib.suppress(Exception):
            p.write_text(_json.dumps(hist, indent=2))

    def get_history(self) -> list[dict]:
        p = _get_predictions_file()
        try:
            return _json.loads(p.read_text()) if p.exists() else []
        except Exception:
            return []

    def kept_prediction_topics(self) -> set[str]:
        """Predictions topics that must stay subscribed: channels with a placed bet
        still waiting for its result (until the result arrives or STALE_PENDING_HOURS)."""
        from src.config import WebsocketTopic
        now = time.time()
        for eid in [e for e, (_c, deadline) in self._awaiting.items() if deadline < now]:
            del self._awaiting[eid]
        ids = list(dict.fromkeys(ch.id for ch, _d in self._awaiting.values()))[:MAX_KEPT_TOPICS]
        return {WebsocketTopic.as_str("Channel", "Predictions", i) for i in ids}

    def mark_channel_stale_pending(self, channel_name: str) -> None:
        """Flips this channel's still-PENDING bets to UNKNOWN. Called when the
        channel goes offline — Twitch predictions can resolve around stream end,
        and the miner constantly channel-hops chasing drops, so the RESOLVED
        websocket event that would normally flip PENDING -> WIN/LOSE is often
        missed once we're no longer subscribed to this channel's PubSub topic.
        Bets whose topic is kept (see kept_prediction_topics) stay PENDING."""
        p = _get_predictions_file()
        try:
            hist = _json.loads(p.read_text()) if p.exists() else []
        except Exception:
            return
        changed = _flip_pending_matching(hist, lambda e: e.get("channel") == channel_name.lower() and e.get("event_id") not in self._awaiting)
        if changed:
            with contextlib.suppress(Exception):
                p.write_text(_json.dumps(hist, indent=2))
