from __future__ import annotations

import asyncio
import logging
import os
from collections import OrderedDict, abc, deque
from datetime import datetime, timedelta, timezone
from functools import partial
from time import time
from typing import TYPE_CHECKING, Any, Final, Literal

import aiohttp

from src.api import GQLClient, HTTPClient
from src.auth import _AuthState
from src.config import (
    GQL_OPERATIONS,
    MAX_CHANNELS,
    ClientType,
    State,
    WebsocketTopic,
)
from src.config.paths import _ACCOUNT_DATA_DIR
from src.diagnostics import Diagnostics
from src.exceptions import (
    ExitRequest,
    MinerException,
    RequestException,
)
from src.i18n import _
from src.models.campaign import DropsCampaign
from src.models.channel import Channel
from src.models.reward_campaign import RewardCampaign
from src.services.channel_service import ChannelService
from src.services.daily_watch import DailyWatch
from src.services.drop_history import finalize_drop_claim, finalize_manual_claim
from src.services.health_monitor_service import HealthMonitorService
from src.services.inventory_service import REWARD_ERRORS, InventoryService
from src.services.irc_service import IRCService
from src.services.maintenance import MaintenanceService
from src.services.manual_mode_store import ManualModeStore
from src.services.message_handlers import MessageHandlerService
from src.services.pause_timer import seconds_until
from src.services.prediction_service import PredictionService
from src.services.scheduler_service import SchedulerService
from src.services.stream_selector import StreamSelector
from src.services.watch_service import WatchService, log_topic_limit
from src.utils import (
    AwaitableValue,
)
from src.utils.debug_memory import run_debug_memory_logger
from src.websocket import WebsocketPool


if TYPE_CHECKING:
    from src.config import ClientInfo, GQLRequest, JsonType
    from src.config.settings import Settings
    from src.models.channel import Stream
    from src.models.drop import TimedDrop
    from src.models.game import Game
    from src.web.gui_manager import WebGUIManager


logger = logging.getLogger("TwitchDrops")
gql_logger = logging.getLogger("TwitchDrops.gql")


class Twitch:
    def __init__(self, settings: Settings):
        self.settings: Settings = settings
        self.diagnostics = Diagnostics(_ACCOUNT_DATA_DIR)
        # State management
        self._state: State = State.IDLE
        self._state_change = asyncio.Event()
        self.wanted_games: list[Game] = []
        self.inventory: list[DropsCampaign] = []
        self._drops: dict[str, TimedDrop] = {}
        self._campaigns: dict[str, DropsCampaign] = {}
        self._claim_finalized_drops: set[str] = set()
        self._mnt_triggers: deque[datetime] = deque()
        # Client type and auth
        # 2026-09-29: WEB (not SMARTBOX/ANDROID_APP) -- matches the real
        # browser session's own identity now that login is a real
        # www.twitch.tv/login session (see src/auth/browser_login.py), so
        # there is no login-vs-browsing identity mismatch to work around
        # anymore (see auth_state.py's headers() for the header side of
        # this same fix).
        self._client_type: ClientInfo = ClientType.WEB
        self._auth_state: _AuthState = _AuthState(self)
        # GUI (will be set by main.py)
        self.gui: WebGUIManager = None  # type: ignore[assignment]
        # API clients (will be initialized after GUI is set)
        self._http_client: HTTPClient | None = None
        self._gql_client: GQLClient | None = None
        # Storing and watching channels
        self.channels: OrderedDict[int, Channel] = OrderedDict()
        self.watching_channel: AwaitableValue[Channel] = AwaitableValue()
        self._idle_topic_ids: list[str] = []
        self._idle_channels_set: set = set()  # all channels currently watched in idle mode
        self._watching_cp_topic_id: str = ""  # CommunityPoints topic for current watching channel
        self._watching_task: asyncio.Task[None] | None = None
        self._watching_restart = asyncio.Event()
        # Manual mode tracking
        self._manual_target_channel: Channel | None = None
        self._manual_target_game: Game | None = None
        self._manual_mode_store = ManualModeStore(_ACCOUNT_DATA_DIR / "manual_mode.json")
        self._pending_manual_mode: dict[str, str] | None = self._manual_mode_store.load()
        # Websocket
        self.websocket = WebsocketPool(self)
        # Maintenance task
        self._mnt_task: asyncio.Task[None] | None = None
        # Services
        self._maintenance_service: MaintenanceService = MaintenanceService(self)
        self._channel_service: ChannelService = ChannelService(self)
        self._message_handler_service: MessageHandlerService = MessageHandlerService(self)
        self._inventory_service: InventoryService = InventoryService(self)
        self._watch_service: WatchService = WatchService(self)
        self.daily_watch = DailyWatch(self, _ACCOUNT_DATA_DIR / "daily_watch.json")
        self._daily_watch_task: asyncio.Task[None] | None = None
        self._memory_guard_task: asyncio.Task[None] | None = None
        self._stream_selector: StreamSelector = StreamSelector()
        # Pause/resume state (PR #65)
        self._is_paused: bool = False
        self._pause_source: str | None = None
        self._pause_until: datetime | None = None  # timed pause deadline (not persisted)
        self._pause_timer: asyncio.Task[None] | None = None
        self._user_override: bool = False
        self._scheduler_task: asyncio.Task[None] | None = None
        self._debug_memory_task: asyncio.Task[None] | None = None
        self._health_monitor: HealthMonitorService = HealthMonitorService(self)
        self._health_task: asyncio.Task[None] | None = None
        self._scheduler_service: SchedulerService = SchedulerService(self)
        from src.services.campaign_alert_service import CampaignAlertService
        self._campaign_alert_service: CampaignAlertService = CampaignAlertService(self)
        self._irc_service: IRCService = IRCService(self)
        self._prediction_service: PredictionService = PredictionService(self)
        # Skip game tracking (set grows until all games tried, then resets)
        self._skipped_games: set[Game] = set()

    def _ensure_api_clients(self) -> None:
        """Ensure API clients are initialized (called after GUI is set)."""
        if self._http_client is None:
            self._http_client = HTTPClient(self.settings, self.gui, self, self._client_type)
        if self._gql_client is None:
            self._gql_client = GQLClient(self._http_client, self._auth_state, self._client_type)

    def set_client_type(self, client_type: ClientInfo) -> None:
        """Switch the identity used for every request (browser login runs as WEB,
        device-code login as SMARTBOX -- a token only works under the identity
        that minted it)."""
        self._client_type = client_type
        if self._http_client is not None:
            self._http_client._client_type = client_type
            session = self._http_client._session
            if session is not None and not session.closed:
                session.headers["User-Agent"] = client_type.USER_AGENT
        if self._gql_client is not None:
            self._gql_client._client_type = client_type

    async def get_session(self):
        """
        Get the HTTP session (for backward compatibility).

        Delegates to HTTPClient.
        """
        self._ensure_api_clients()
        assert self._http_client is not None
        return await self._http_client.get_session()

    def request(self, method: str, url: str | Any, **kwargs):
        """
        Make an HTTP request (for backward compatibility).

        Delegates to HTTPClient.
        """
        self._ensure_api_clients()
        assert self._http_client is not None
        return self._http_client.request(method, url, **kwargs)

    async def shutdown(self) -> None:
        start_time = time()
        self.stop_watching()
        if self._watching_task is not None:
            self._watching_task.cancel()
            self._watching_task = None
        if self._daily_watch_task is not None:
            self._daily_watch_task.cancel()
            self._daily_watch_task = None
        if self._mnt_task is not None:
            self._mnt_task.cancel()
            self._mnt_task = None
        if self._scheduler_task is not None:
            self._scheduler_task.cancel()
            self._scheduler_task = None
        if self._health_task is not None:
            self._health_task.cancel()
            self._health_task = None
        # stop websocket and close HTTP session
        await self.websocket.stop(clear_topics=True)
        await self._irc_service.stop()
        if self._http_client is not None:
            await self._http_client.close()
        self._drops.clear()
        self._campaigns.clear()
        self.channels.clear()
        self.inventory.clear()
        self._auth_state.clear()
        self._channel_service.clear_bans()
        self.diagnostics.stop_logs()
        self.wanted_games.clear()
        self._mnt_triggers.clear()
        # wait at least half a second + whatever it takes to complete the closing
        # this allows aiohttp to safely close the session
        await asyncio.sleep(start_time + 0.5 - time())

    def wait_until_login(self) -> abc.Coroutine[Any, Any, Literal[True]]:
        """Wait until the user is logged in."""
        return self._auth_state._logged_in.wait()

    def request_games_update(self) -> bool:
        """Queue a mining-policy recalculation, only from the idle state."""
        if self._state is not State.IDLE:
            return False
        self.change_state(State.GAMES_UPDATE)
        return True

    def request_inventory_refresh(self) -> None:
        """Rebuild the inventory from Twitch (a reward goal finished or changed state)."""
        self.change_state(State.INVENTORY_FETCH)

    def change_state(self, state: State) -> None:
        """Change the current state of the miner."""
        if self._state is not State.EXIT:
            # prevent state changing once we switch to exit state
            self._state = state
        self._state_change.set()

    def get_change_state_callable(self, state: State) -> abc.Callable[[], None]:
        """Return a callable that changes state when invoked (deferred call for GUI usage)."""
        return partial(self.change_state, state)

    def skip_current_game(self) -> None:
        """Skip the current game; accumulates skipped games until all tried, then resets."""
        watching_channel = self.watching_channel.get_with_default(None)
        if watching_channel is not None and watching_channel.game is not None:
            self._skipped_games.add(watching_channel.game)
        self.change_state(State.CHANNEL_SWITCH)

    def clear_skipped_games(self) -> None:
        """
        Un-skip every game skipped via skip_current_game().

        The skip set otherwise only clears once every watchable game has
        been cycled through, which can take arbitrarily long (or never
        happen) — leaving a skipped game excluded with no way to revert
        (QFTFHT, Discord, 2026-08-13). Called from the "Start Drop Mining"
        action, since that's the user's explicit "reconsider everything" signal.
        """
        self._skipped_games.clear()

    def close(self) -> None:
        """
        Called when the application is requested to close by the user,
        usually by the console or application window being closed.
        """
        self.change_state(State.EXIT)

    def pause(self, source: str = "user", until: datetime | None = None) -> None:
        """Pause the miner. With `until`, the pause ends by itself at that moment."""
        if source == "user":
            self._user_override = True
        self._cancel_pause_timer()
        self._is_paused = True
        self._pause_source = source
        self._pause_until = until
        if until is not None:
            self._pause_timer = asyncio.create_task(self._pause_timer_run(until))
        self.change_state(State.PAUSED)
        asyncio.create_task(self.gui.broadcast_pause_state(True, until))

    def resume(self, *, user_override: bool = False) -> None:
        """Resume the miner."""
        self._cancel_pause_timer()
        if user_override:
            self._user_override = True
            self._pause_source = None
        self._is_paused = False
        self._pause_source = None
        self._pause_until = None
        self.change_state(State.INVENTORY_FETCH)
        asyncio.create_task(self.gui.broadcast_pause_state(False, None))

    def _cancel_pause_timer(self) -> None:
        timer, self._pause_timer = self._pause_timer, None
        if timer is not None and timer is not asyncio.current_task():
            timer.cancel()

    async def _pause_timer_run(self, until: datetime) -> None:
        await asyncio.sleep(seconds_until(until))
        self._pause_timer = None
        if self._is_paused and self._pause_until == until:
            # Expired: drop the user override so the scheduler (if enabled) applies again.
            self._user_override = False
            self.resume()
            self._scheduler_service.trigger_check()

    def is_paused(self) -> bool:
        """Return whether the miner is currently paused."""
        return self._is_paused

    def pause_until(self) -> datetime | None:
        """Deadline of the current timed pause, or None (not paused / until resumed)."""
        return self._pause_until if self._is_paused else None

    def print(self, message: str, *, collapse_key: str | None = None) -> None:
        """Print a message in the GUI."""
        self.gui.print(message, collapse_key=collapse_key)

    def _remove_channel_topics(self, channels: abc.Iterable[Channel]) -> None:
        """Remove websocket topics for a list of channels."""
        topics_to_remove: list[str] = []
        for channel in channels:
            topics_to_remove.append(WebsocketTopic.as_str("Channel", "StreamState", channel.id))
            topics_to_remove.append(WebsocketTopic.as_str("Channel", "StreamUpdate", channel.id))
        if topics_to_remove:
            self.websocket.remove_topics(topics_to_remove)

    def _clear_idle_watch(self) -> None:
        """
        Drop all idle-watch bookkeeping (channel set + subscribed topics).

        2026-09-17, user-reported (temperance, Discord, 13.09.): this used to
        run only at the TOP of the State.IDLE branch, right before
        re-populating _idle_channels_set for a fresh idle session -- there
        was no matching cleanup on the way OUT of idle. State.CHANNEL_SWITCH
        finding a real drop-eligible channel calls self.watch(new_watching)
        but never touched _idle_channels_set, so it kept whatever idle
        channels were left over from the last idle period. watch_loop's
        idle-parallel block reads that set unconditionally every iteration
        regardless of app state, so it kept sending "Watch sent OK (idle)"
        to those stale channels in parallel with the real drop watch --
        exactly the reported symptom ("only drops should be watched under
        these conditions"). Called from both directions now: entering IDLE
        (clear before repopulating) and leaving it for real drop-farming.
        """
        if self._idle_topic_ids:
            keep = self._prediction_service.kept_prediction_topics()
            self.websocket.remove_topics([t for t in self._idle_topic_ids if t not in keep])
            self._idle_topic_ids = [t for t in self._idle_topic_ids if t in keep]
        self._idle_channels_set = set()

    async def run(self) -> None:
        """Main entry point for the miner - handles exit requests."""
        self.diagnostics.start_logs()
        try:
            while True:
                try:
                    await self._run()
                    break
                except ExitRequest:
                    break
                except aiohttp.ContentTypeError as exc:
                    raise RequestException(_.t["login"]["unexpected_content"]) from exc
        finally:
            self._channel_service.clear_bans()
            self.diagnostics.stop_logs()

    async def _run(self) -> None:
        """
        Main method that runs the whole client.

        Here, we manage several things, specifically:
        • Fetching the drops inventory to make sure that everything we can claim, is claimed
        • Selecting a stream to watch, and watching it
        • Changing the stream that's being watched if necessary
        """
        # Initialize API clients now that GUI is available
        self._ensure_api_clients()
        # Started before get_auth() so a login that never completes is reported too.
        if self._health_task is None:
            self._health_task = asyncio.create_task(self._health_monitor.run())
        auth_state = await self.get_auth()
        await self.websocket.start()
        await self._irc_service.start()
        # NOTE: watch task is explicitly restarted on each new run
        if self._watching_task is not None:
            self._watching_task.cancel()
        self._watching_task = asyncio.create_task(self._watch_service.watch_loop())
        # own task: watch_loop idles when nothing is being mined, daily watch must not
        if self._daily_watch_task is not None:
            self._daily_watch_task.cancel()
        self._daily_watch_task = asyncio.create_task(self.daily_watch.run())
        if self._memory_guard_task is None:
            from src.services import memory_guard  # noqa: PLC0415
            from src.web.app import _restart_self  # noqa: PLC0415

            self._memory_guard_task = asyncio.create_task(memory_guard.run(_restart_self))
        # Start scheduler service
        if self._scheduler_task is not None:
            self._scheduler_task.cancel()
        self._scheduler_task = asyncio.create_task(self._scheduler_service.run_scheduler())
        # 2026-09-17, GitHub issue #12: opt-in periodic RSS + long-lived
        # collection size logging, off by default (TDM_DEBUG_MEMORY=1 to
        # enable) -- see src/utils/debug_memory.py's module docstring for
        # why this exists instead of a guess-fix.
        if os.environ.get("TDM_DEBUG_MEMORY"):
            if self._debug_memory_task is not None:
                self._debug_memory_task.cancel()
            self._debug_memory_task = asyncio.create_task(run_debug_memory_logger(self))
        # Add default topics
        self.websocket.add_topics(
            [
                WebsocketTopic(
                    "User", "Drops", auth_state.user_id, self._message_handler_service.process_drops
                ),
                WebsocketTopic(
                    "User",
                    "Notifications",
                    auth_state.user_id,
                    self._message_handler_service.process_notifications,
                ),
            ]
        )
        if self.settings.idle_use_followed:
            followed = await self._fetch_followed_channels()
            existing = {ch.lower() for ch in self.settings.idle_channels}
            for login in followed:
                if login not in existing:
                    self.settings.idle_channels.append(login)
                    existing.add(login)
            logger.info(f"Follower import: added {len(followed)} channels to idle pool")
        full_cleanup: bool = False
        channels: Final[OrderedDict[int, Channel]] = self.channels
        self.change_state(State.INVENTORY_FETCH)
        while True:
            if self._state is State.PAUSED:
                # the ⏸ marker stays outside the translation, like 💤 for the idle statuses
                self.gui.status.update("⏸ " + _.t["status"].get("paused", "Mining paused"))
                self.stop_watching()
                self._state_change.clear()
                await self._state_change.wait()
                continue
            elif self._state is State.IDLE:
                self.gui.status.update(_.t["gui"]["status"]["idle"])
                self.stop_watching()
                # Remove any previously added idle channel topics to prevent accumulation
                self._clear_idle_watch()
                # Try idle watch if channels are configured or followed auto-mode is on
                if self.settings.idle_channels or self.settings.idle_use_followed:
                    logger.info(f"Idle watch: trying channels {self.settings.idle_channels}")
                    idle_parallel = getattr(self.settings, "idle_parallel", True)
                    if idle_parallel:
                        idle_chs = await self._fetch_all_idle_channels()
                    else:
                        single = await self._fetch_idle_channel()
                        idle_chs = [single] if single else []
                    if idle_chs:
                        self._idle_channels_set = set(idle_chs)
                        names = ", ".join(ch.name for ch in idle_chs)
                        logger.info(f"Idle watch: watching {len(idle_chs)} channel(s): {names}")
                        # the 💤 marker stays outside the translation: the dashboard detects idle state by it
                        self.gui.status.update(
                            "💤 " + _.t["status"].get("idle", "Idle: {channels}").format(channels=names)
                        )
                        # Use first channel as primary for display/watch_loop
                        self.watch(idle_chs[0], update_status=False)
                        idle_topics: list[WebsocketTopic] = [
                            WebsocketTopic(
                                "Channel",
                                "StreamState",
                                ch.id,
                                self._message_handler_service.process_idle_stream_state,
                            )
                            for ch in idle_chs
                        ]
                        self._idle_topic_ids = [str(t) for t in idle_topics]
                        try:
                            self.websocket.add_topics(idle_topics)
                            logger.info(f"Idle watch: subscribed StreamState for {names}")
                        except MinerException:
                            # Pool fills whatever fits before raising (see WebsocketPool.
                            # add_topics), so this is a capacity cap, not data loss — but
                            # left uncaught it was fatal and took the whole miner down
                            # (Sparx419, Discord, 2026-08-12).
                            logger.warning(
                                f"Topic limit reached — some idle channels not subscribed "
                                f"for StreamState ({names})"
                            )
                        # Predictions before CommunityPoints for the same reason watch()
                        # prioritizes Predictions over Moments: betting is what users
                        # rely on and report on, channel-points tracking is secondary —
                        # whichever topic type is requested last starves first once the
                        # pool is tight (temperance, Discord, 2026-07-23).
                        if self.settings.make_predictions:
                            pred_whitelist = [c.lower() for c in self.settings.prediction_channels]
                            for ch in idle_chs[1:]:
                                if pred_whitelist and ch._login.lower() not in pred_whitelist:
                                    continue
                                pred_topic_id = WebsocketTopic.as_str("Channel", "Predictions", ch.id)
                                if pred_topic_id not in self._idle_topic_ids:
                                    try:
                                        self.websocket.add_topics([WebsocketTopic(
                                            "Channel", "Predictions", ch.id,
                                            self._prediction_service.process_prediction,
                                        )])
                                        self._idle_topic_ids.append(pred_topic_id)
                                        # Unlike watch()'s primary-channel subscribe, this path had no
                                        # success log — made it impossible to tell from logs alone
                                        # whether secondary idle channels ever got Predictions at all
                                        # (silently working vs. silently broken looked identical).
                                        logger.info(f"Predictions subscribed for {ch.name} (idle)")
                                    except Exception:
                                        logger.warning(f"Predictions topic limit — skipping {ch.name}")
                        # Subscribe CommunityPoints for all additional idle channels
                        if self.settings.claim_channel_points:
                            for ch in idle_chs[1:]:
                                cp_topic_id = WebsocketTopic.as_str("Channel", "CommunityPoints", ch.id)
                                if cp_topic_id not in self._idle_topic_ids:
                                    try:
                                        self.websocket.add_topics([WebsocketTopic(
                                            "Channel", "CommunityPoints", ch.id,
                                            self._message_handler_service.process_community_points,
                                        )])
                                        self._idle_topic_ids.append(cp_topic_id)
                                    except Exception:
                                        logger.warning(f"CP topic limit — skipping {ch.name}")
                    else:
                        logger.info("Idle watch: no idle channels online")
                # clear the flag and wait until it's set again
                self._state_change.clear()
            elif self._state is State.INVENTORY_FETCH:
                # ensure the websocket is running
                await self.websocket.start()
                await self.fetch_inventory()
                asyncio.create_task(
                    self._campaign_alert_service.check_and_alert(list(self.inventory))
                )
                self.gui.set_games({campaign.game for campaign in self.inventory})
                # Broadcast unwanted items (based on settings)
                self.gui.broadcast_wanted_items()
                # Save state on every inventory fetch
                self.change_state(State.GAMES_UPDATE)
            elif self._state is State.GAMES_UPDATE:
                # claim drops from expired and active campaigns
                logger.info("Checking for claimable drops")
                logger.debug("Campaigns in inventory: %s", self.inventory)
                for campaign in self.inventory:
                    if not campaign.upcoming:
                        for drop in campaign.drops:
                            # If drop is fully complete but has no claim_id (WebSocket missed),
                            # generate a synthetic claim_id so can_claim returns True
                            if (
                                not drop.is_claimed
                                and drop.claim_id is None
                                and hasattr(drop, "progress")
                                and drop.progress >= 1.0
                            ):
                                logger.info(f"Generating synthetic claim_id for completed drop: {drop.id}")
                                await drop.generate_claim()
                            if finalize_manual_claim(self, campaign, drop):
                                continue
                            if drop.can_claim:
                                claimed = await drop.claim()
                                if claimed:
                                    finalize_drop_claim(self, campaign, drop)
                # figure out which games we want based on games_to_watch whitelist
                self.wanted_games.clear()
                games_to_watch: list[str] = self.settings.games_to_watch
                next_hour: datetime = datetime.now(timezone.utc) + timedelta(hours=1)
                logger.info("games_to_watch: %s", games_to_watch)
                logger.info(
                    "inventory has %d eligible campaigns",
                    sum(1 for c in self.inventory if c.eligible),
                )
                logger.debug("inventories: %s", self.inventory)

                # Log detailed game -> campaigns -> channels mapping
                if logger.isEnabledFor(logging.DEBUG):
                    self._output_campaign_mapping(next_hour)

                logger.info("Building wanted games list")
                # Build wanted_games list preserving the order from games_to_watch
                self.wanted_games = self._stream_selector.get_wanted_games(
                    self.settings, self.inventory
                )
                logger.info("Wanted games list built")

                if self.wanted_games:
                    logger.info(
                        "Wanted games: %s", ", ".join(game.name for game in self.wanted_games)
                    )
                else:
                    logger.warning(
                        "No wanted games found! games_to_watch=%s, eligible_campaigns=%d",
                        games_to_watch,
                        sum(
                            1 for c in self.inventory if c.eligible and c.can_earn_within(next_hour)
                        ),
                    )

                # Handle manual mode: check if manual game still has drops
                if self.is_manual_mode():
                    manual_has_drops = any(
                        campaign.can_earn_within(next_hour)
                        and campaign.game == self._manual_target_game
                        for campaign in self.inventory
                    )
                    if not manual_has_drops:
                        self.exit_manual_mode("All drops completed for manual game")
                    elif self._manual_target_game in self.wanted_games:
                        # Move manual game to front of wanted_games for priority
                        self.wanted_games.remove(self._manual_target_game)
                        self.wanted_games.insert(0, self._manual_target_game)
                        logger.info(
                            f"Manual mode: prioritizing game {self._manual_target_game.name}"
                        )

                full_cleanup = True
                self.restart_watching()
                self.change_state(State.CHANNELS_CLEANUP)
            elif self._state is State.CHANNELS_CLEANUP:
                self.gui.status.update(_.t["gui"]["status"]["cleanup"])
                # A reload drops every channel, and discovery only returns each game's top
                # channels: a watched channel outside those would lose its stream topics and
                # never get a stream-down event. Re-check it and keep it tracked while live.
                keep_channel: Channel | None = None
                if self.wanted_games:
                    keep_channel = self.watching_channel.get_with_default(None)
                    if keep_channel is not None:
                        await self._watch_service.recheck_failing_channel(keep_channel)
                        if keep_channel.offline:  # the normal offline path switches away
                            keep_channel = None
                if not self.wanted_games or full_cleanup:
                    # no games selected or we're doing full cleanup: remove everything
                    to_remove_channels: list[Channel] = [
                        ch for ch in channels.values() if ch is not keep_channel
                    ]
                else:
                    # remove all channels that:
                    to_remove_channels = [
                        channel
                        for channel in channels.values()
                        if (
                            not channel.acl_based  # aren't ACL-based
                            and (
                                channel.offline  # and are offline
                                # or online but aren't streaming the game we want anymore
                                or (channel.game is None or channel.game not in self.wanted_games)
                            )
                        )
                    ]
                full_cleanup = False
                if keep_channel is not None:
                    channels[keep_channel.id] = keep_channel
                if to_remove_channels:
                    self._remove_channel_topics(to_remove_channels)
                    for channel in to_remove_channels:
                        del channels[channel.id]
                        # Don't remove from GUI - batch_update in CHANNELS_FETCH will handle it atomically
                    del to_remove_channels
                if self.wanted_games:
                    self.change_state(State.CHANNELS_FETCH)
                else:
                    # with no games available, we switch to IDLE after cleanup
                    self.gui.channels.clear()
                    self.print(
                        _.t["status"]["no_campaign"],
                        collapse_key="status.no_campaign",
                    )
                    self.change_state(State.IDLE)
            elif self._state is State.CHANNELS_FETCH:
                self.gui.status.update(_.t["gui"]["status"]["gathering"])
                # start with all current channels, keep them in memory for smooth update
                new_channels: set[Channel] = set(channels.values())
                channels.clear()
                # gather and add ACL channels from campaigns
                # NOTE: we consider only campaigns that can be progressed
                # NOTE: we use another set so that we can set them online separately
                no_acl: set[Game] = set()
                flagless: set[Game] = set()
                acl_channels: set[Channel] = set()
                next_hour = datetime.now(timezone.utc) + timedelta(hours=1)
                for campaign in self.inventory:
                    if campaign.game in self.wanted_games and campaign.can_earn_within(next_hour):
                        if campaign.allowed_channels:
                            acl_channels.update(campaign.allowed_channels)
                        elif isinstance(campaign, RewardCampaign):
                            flagless.add(campaign.game)
                        else:
                            no_acl.add(campaign.game)
                # remove all ACL channels that already exist from the other set
                acl_channels.difference_update(new_channels)
                # use the other set to set them online if possible
                await self.bulk_check_online(acl_channels)
                # finally, add them as new channels
                new_channels.update(acl_channels)
                for game in no_acl:
                    # for every campaign without an ACL, for it's game,
                    # add a list of live channels with drops enabled
                    try:
                        new_channels.update(await self.get_live_streams(game, drops_enabled=True))
                    except ExitRequest:
                        raise
                    except Exception as exc:
                        logger.warning(f"Failed to fetch channels for {game.name}: {exc} — skipping")
                for game in flagless:
                    # Reward campaigns progress on any live channel in the category, with or
                    # without the drops flag. Added after the lookup above, so a drops-enabled
                    # Channel is kept (set.update leaves an equal existing element in place).
                    try:
                        found = await asyncio.wait_for(
                            self.get_live_streams(game, drops_enabled=False), timeout=5
                        )
                    except ExitRequest:
                        raise
                    except REWARD_ERRORS:
                        logger.warning(f"Open Reward Campaign channel directory for {game.name} is unavailable")
                        continue
                    for channel in found:
                        if channel not in new_channels:
                            # the directory entry has no flag; the inventory decides eligibility
                            channel._stream.drops_enabled = channel._has_earnable_drops()
                    new_channels.update(found)
                # Filter account-specific bans before priority sorting and the tracking cap.
                retained_channels = [channel for channel in (
                    self.watching_channel.get_with_default(None), self._manual_target_channel,
                ) if channel is not None]
                unbanned_channels = await self._channel_service.filter_banned_channels(
                    new_channels, retained_channels=retained_channels,
                )
                banned_channels = [channel for channel in (
                    *new_channels, *retained_channels,
                ) if channel.banned]
                self._remove_channel_topics(set(banned_channels))
                for channel in banned_channels:
                    channel.remove()
                # sort them descending by viewers, by priority and by game priority
                # NOTE: Viewers sort also ensures ONLINE channels are sorted to the top
                # NOTE: We can drop using the set now, because there's no more channels being added
                ordered_channels: list[Channel] = ChannelService.order_by_viewers(
                    unbanned_channels, getattr(self.settings, "prefer_small_streamers", False) is True
                )
                ordered_channels.sort(key=lambda ch: ch.acl_based, reverse=True)
                ordered_channels.sort(key=self._channel_service.get_priority)
                # ensure that we won't end up with more channels than we can handle
                # NOTE: we trim from the end because that's where the non-priority,
                # offline (or online but low viewers) channels end up
                to_remove_channels = ordered_channels[MAX_CHANNELS:]
                ordered_channels = ordered_channels[:MAX_CHANNELS]
                if to_remove_channels:
                    # tracked channels and gui were cleared earlier, so no need to do it here
                    # just make sure to unsubscribe from their topics
                    self._remove_channel_topics(to_remove_channels)
                    del to_remove_channels
                # set our new channel list and update GUI in one batch
                for channel in ordered_channels:
                    channels[channel.id] = channel
                # Batch update GUI - prevents flickering from individual adds
                self.gui.channels.batch_update(ordered_channels)
                # subscribe to these channel's state updates
                to_add_topics: list[WebsocketTopic] = []
                for channel_id in channels:
                    to_add_topics.append(
                        WebsocketTopic(
                            "Channel",
                            "StreamState",
                            channel_id,
                            self._message_handler_service.process_stream_state,
                        )
                    )
                    to_add_topics.append(
                        WebsocketTopic(
                            "Channel",
                            "StreamUpdate",
                            channel_id,
                            self._message_handler_service.process_stream_update,
                        )
                    )
                try:
                    self.websocket.add_topics(to_add_topics)
                except MinerException:
                    log_topic_limit("channels", "Topic limit reached — too many channels, some won't be tracked")
                # relink watching channel after cleanup
                # NOTE: this replaces 'self.watching_channel's internal value with the new object
                # Don't call stop_watching() here - let CHANNEL_SWITCH handle it to avoid clearing drop display
                watching_channel = self.watching_channel.get_with_default(None)
                if watching_channel is not None:
                    new_watching: Channel | None = channels.get(watching_channel.id)
                    if new_watching is not None and self.can_watch(new_watching):
                        self.watch(new_watching, update_status=False)
                    # If channel not found, CHANNEL_SWITCH will handle selecting a new one
                    del new_watching
                # pre-display the active drop with a substracted minute
                for channel in channels.values():
                    # check if there's any channels we can watch first
                    if self.can_watch(channel):
                        if (active_campaign := self.get_active_campaign(channel)) is not None and (
                            active_drop := active_campaign.first_drop
                        ) is not None:
                            active_drop.display(countdown=False, subone=True)
                        break
                self._restore_manual_mode(channels.values())
                self.change_state(State.CHANNEL_SWITCH)
                del (
                    no_acl,
                    flagless,
                    acl_channels,
                    new_channels,
                    unbanned_channels,
                    banned_channels,
                    retained_channels,
                    to_add_topics,
                    ordered_channels,
                    watching_channel,
                )
            elif self._state is State.CHANNEL_SWITCH:
                self.gui.status.update(_.t["gui"]["status"]["switching"])

                # Determine the best channel to watch
                new_watching: Channel | None = None  # type: ignore[no-redef]
                selected_channel: Channel | None = self.gui.channels.get_selection()
                watching_channel: Channel | None = self.watching_channel.get_with_default(None)  # type: ignore[no-redef]

                # Handle user selection
                if selected_channel is not None and self.can_watch(selected_channel):
                    # Check if this is a game change -> enter manual mode
                    if watching_channel and selected_channel.game != watching_channel.game:
                        self.enter_manual_mode(selected_channel)
                    new_watching = selected_channel
                # Handle manual mode
                elif self.is_manual_mode():
                    # Try to stay on manual target channel
                    if self._manual_target_channel and self.can_watch(self._manual_target_channel):
                        new_watching = self._manual_target_channel
                    else:
                        # Manual channel offline, find another channel for same game
                        for channel in channels.values():
                            if channel.game == self._manual_target_game and self.can_watch(channel):
                                new_watching = channel
                                self._manual_target_channel = channel
                                game_name = (
                                    self._manual_target_game.name
                                    if self._manual_target_game
                                    else "Unknown"
                                )
                                logger.info(
                                    f"Manual mode: switching to {channel.name} (same game: {game_name})"
                                )
                                break
                        # No channels available for manual game -> exit manual mode
                        if new_watching is None:
                            self.exit_manual_mode("No channels available for manual game")
                # Auto-select best channel based on priority
                else:
                    skipped = self._skipped_games

                    def _streak_key(ch: Channel) -> int:
                        return 0 if self._stream_selector._has_unclaimed_streak_today(ch.name) else 1

                    if skipped:
                        # Skip mode: find channel from a game not yet skipped
                        watchable = sorted(
                            channels.values(), key=self._channel_service.get_priority
                        )
                        watchable = sorted(watchable, key=_streak_key)
                        for channel in watchable:
                            if self.can_watch(channel) and channel.game not in skipped:
                                new_watching = channel
                                break
                        # All games skipped → reset and pick best available
                        if new_watching is None:
                            self._skipped_games.clear()
                            watchable = sorted(
                                channels.values(), key=self._channel_service.get_priority
                            )
                            watchable = sorted(watchable, key=_streak_key)
                            for channel in watchable:
                                if self.can_watch(channel):
                                    new_watching = channel
                                    break
                    else:
                        watchable = sorted(
                            channels.values(), key=self._channel_service.get_priority
                        )
                        watchable = sorted(watchable, key=_streak_key)
                        for channel in watchable:
                            if self.can_watch(channel) and self.should_switch(channel):
                                new_watching = channel
                                break

                if new_watching is not None:
                    # Switch to new channel -- drop any leftover idle-watch
                    # bookkeeping first (see _clear_idle_watch's own comment)
                    # so watch_loop's idle-parallel block doesn't keep
                    # sending watch payloads to stale idle channels once
                    # we're actively drop-farming again.
                    self._clear_idle_watch()
                    self.watch(new_watching)
                    asyncio.create_task(self._irc_service.join(new_watching.name))
                    # Display the active drop for the new channel
                    if (active_campaign := self.get_active_campaign(new_watching)) is not None and (
                        active_drop := active_campaign.first_drop
                    ) is not None:
                        active_drop.display(countdown=False, subone=True)
                    self._state_change.clear()
                elif watching_channel is not None and self.can_watch(watching_channel):
                    # Continue watching current channel
                    if self.is_manual_mode() and self._manual_target_game:
                        status_text = f"🎯 Manual Mode: Watching {watching_channel.name} for {self._manual_target_game.name}"
                    else:
                        status_text = _.t["status"]["watching"].format(
                            channel=watching_channel.name
                        )
                    self.gui.status.update(status_text)
                    self._state_change.clear()
                else:
                    # No channels available to watch
                    self.print(_.t["status"]["no_channel"])
                    self.change_state(State.IDLE)
            elif self._state is State.EXIT:
                self.gui.status.update(_.t["gui"]["status"]["exiting"])
                # we've been requested to exit the application
                break
            if self._state is State.IDLE and not self._idle_topic_ids:
                try:
                    await asyncio.wait_for(self._state_change.wait(), timeout=3600)
                except asyncio.TimeoutError:
                    logger.info("Idle for 1 hour — refreshing campaigns")
                    self.change_state(State.INVENTORY_FETCH)
            else:
                await self._state_change.wait()

    async def _fetch_followed_channels(self) -> list[str]:
        try:
            resp = await self.gql_request(GQL_OPERATIONS["FollowedChannels"])
            # The ChannelFollows persisted query nests the requesting user's
            # follows under "user" (the queried user), not "currentUser" —
            # the old currentUser path is always None/missing, so this always
            # returned zero followed channels. idle_use_followed therefore
            # never had anything beyond the manually configured idle_channels
            # to draw from, which starved idle-parallel Predictions of any
            # channel to bet on outside of active drop-farming.
            edges = (
                resp.get("data", {})
                .get("user", {})
                .get("follows", {})
                .get("edges", [])
            )
            return [e["node"]["login"].lower() for e in edges if e.get("node", {}).get("login")]
        except Exception as e:
            logger.warning(f"Failed to fetch followed channels: {e}")
            return []

    async def _fetch_followed_live_logins(self) -> list[str]:
        """Fetch logins of live followed channels via Helix; falls back to GQL on 401."""
        try:
            auth = await self.get_auth()
            user_id = auth.user_id
            # 2026-09-29: self._client_type is now the SAME identity the
            # access_token was minted under (a real browser session, see
            # auth_state.py's _browser_login) -- no separate LOGIN_CLIENT to
            # reconcile against anymore.
            client_id = self._client_type.CLIENT_ID
            access_token = auth.access_token
            headers = {
                "Authorization": f"Bearer {access_token}",
                "Client-Id": client_id,
            }
            logins: list[str] = []
            cursor: str | None = None
            helix_ok = True
            for _ in range(5):
                url = f"https://api.twitch.tv/helix/streams/followed?user_id={user_id}&first=100"
                if cursor:
                    url += f"&after={cursor}"
                async with self._http_client.request("GET", url, headers=headers) as resp:
                    if resp.status == 401:
                        helix_ok = False
                        break
                    if resp.status != 200:
                        body = await resp.text()
                        logger.warning(f"Idle (followed): Helix returned {resp.status}: {body[:200]}")
                        break
                    data = await resp.json()
                logins.extend(s["user_login"] for s in data.get("data", []))
                cursor = data.get("pagination", {}).get("cursor")
                if not cursor:
                    break
            if helix_ok:
                logger.info(f"Idle (followed): {len(logins)} live followed channels")
                return logins
            # Helix 401 — token lacks user:read:follows scope, fall back to GQL
            logger.info("Idle (followed): Helix 401, falling back to GQL followed list")
            return await self._fetch_followed_channels()
        except Exception as exc:
            logger.warning(f"Could not fetch followed live channels: {exc}")
            return []

    async def _fetch_subscribed_channels(self, candidate_logins: list[str]) -> list[str]:
        """Check which of the given channel logins the account currently holds
        an active subscription to.

        Channel points accrue from watching regardless of subscription status, so
        "channels with points history" and "channels I'm subscribed to" are two
        genuinely separate sets — this checks the latter via Helix, which is the
        only reliable source (the GQL subscribedChannels/subscriptionBenefits
        fields silently return empty/null for this app's token, even when a
        subscription exists). Helix's /subscriptions endpoint requires
        broadcaster-level auth for the "list my subscribers" direction, but the
        /subscriptions/user variant (checking one broadcaster/viewer pair) works
        fine with a regular user token and the user_subscriptions scope this app
        already has.
        """
        if not candidate_logins:
            return []
        try:
            auth = await self.get_auth()
            user_id = auth.user_id
            # 2026-09-29: self._client_type is now the SAME identity the
            # access_token was minted under (a real browser session, see
            # auth_state.py's _browser_login) -- no separate LOGIN_CLIENT to
            # reconcile against anymore.
            client_id = self._client_type.CLIENT_ID
            access_token = auth.access_token
            headers = {
                "Authorization": f"Bearer {access_token}",
                "Client-Id": client_id,
            }
            # Resolve logins -> broadcaster ids (Helix allows up to 100 per call)
            id_to_login: dict[str, str] = {}
            for i in range(0, len(candidate_logins), 100):
                batch = candidate_logins[i:i + 100]
                params = [("login", login) for login in batch]
                async with self._http_client.request(
                    "GET", "https://api.twitch.tv/helix/users", params=params, headers=headers
                ) as resp:
                    if resp.status != 200:
                        continue
                    data = await resp.json()
                for u in data.get("data", []):
                    id_to_login[u["id"]] = u["login"].lower()

            subscribed: list[str] = []
            # Bounded concurrency — 253 sequential round-trips would be slow,
            # but hammering all of them at once risks Helix rate limits.
            sem = asyncio.Semaphore(8)

            async def check(broadcaster_id: str, login: str) -> None:
                async with sem:
                    url = (
                        "https://api.twitch.tv/helix/subscriptions/user"
                        f"?broadcaster_id={broadcaster_id}&user_id={user_id}"
                    )
                    try:
                        async with self._http_client.request(
                            "GET", url, headers=headers
                        ) as resp:
                            if resp.status == 200:
                                data = await resp.json()
                                if data.get("data"):
                                    subscribed.append(login)
                    except Exception:
                        pass

            await asyncio.gather(*(check(bid, login) for bid, login in id_to_login.items()))
            logger.info(
                f"Subscribed channels: {len(subscribed)}/{len(candidate_logins)} checked"
            )
            return subscribed
        except Exception as e:
            logger.warning(f"Failed to fetch subscribed channels: {e}")
            return []

    async def _fetch_idle_channel_by_login(self, login: str) -> Channel | None:
        """Fetch a specific channel by login and return it if online."""
        from src.models.channel import Stream
        # Twitch logins are canonically lowercase; user-configured idle_channels
        # entries may carry whatever case the user typed/pasted (e.g. "Jynxzi").
        # Normalizing here keeps channel._login consistent with the lowercase
        # login used everywhere else (channel points tracking, predictions,
        # watch streaks), instead of splitting the same channel's data across
        # two case-variant keys.
        login = login.lower()
        try:
            response = await self.gql_request(
                GQL_OPERATIONS["GetStreamInfo"].with_variables({"channel": login})
            )
            user_data = response["data"]["user"]
            if not user_data or not user_data.get("stream"):
                return None
            channel = Channel(self, id=user_data["id"], login=login, display_name=user_data.get("displayName"))
            channel.update_logo(user_data)
            channel._stream = Stream.from_get_stream(channel, user_data)
            if channel.game is not None:
                from src.services.daily_watch import remember_box_art  # noqa: PLC0415

                await remember_box_art(self, channel.game)
            return channel
        except Exception as exc:
            logger.debug(f"Idle channel fetch failed for {login}: {exc}")
            return None

    async def _fetch_idle_channel(self) -> Channel | None:
        """Return the first online idle channel (manual list + optionally followed)."""
        logins: list[str] = list(self.settings.idle_channels)
        if self.settings.idle_use_followed:
            followed = await self._fetch_followed_live_logins()
            seen = set(logins)
            for login in followed:
                if login not in seen:
                    logins.append(login)
                    seen.add(login)
        for login in logins:
            channel = await self._fetch_idle_channel_by_login(login)
            if channel is not None:
                return channel
        return None

    async def _fetch_all_idle_channels(self) -> list:
        """Return ALL online idle channels (for parallel idle watching)."""
        logins: list[str] = list(self.settings.idle_channels)
        if self.settings.idle_use_followed:
            followed = await self._fetch_followed_live_logins()
            seen = set(logins)
            for login in followed:
                if login not in seen:
                    logins.append(login)
                    seen.add(login)
        results = []
        for login in logins:
            channel = await self._fetch_idle_channel_by_login(login)
            if channel is not None:
                results.append(channel)
        return results

    def can_watch(self, channel: Channel) -> bool:
        """Delegate to WatchService."""
        return self._watch_service.can_watch(channel)

    def should_switch(self, channel: Channel) -> bool:
        """Delegate to WatchService."""
        return self._watch_service.should_switch(channel)

    def watch(self, channel: Channel, *, update_status: bool = True) -> None:
        """Delegate to WatchService."""
        self._watch_service.watch(channel, update_status=update_status)

    def stop_watching(self) -> None:
        """Delegate to WatchService."""
        _ch = self.watching_channel.get_with_default(None)
        if _ch is not None:
            asyncio.create_task(self._irc_service.part(_ch.name))
        self._watch_service.stop_watching()

    def restart_watching(self) -> None:
        """Delegate to WatchService."""
        self._watch_service.restart_watching()

    def is_manual_mode(self) -> bool:
        """Check if manual mode is currently active."""
        return self._manual_target_channel is not None and self._manual_target_game is not None

    def enter_manual_mode(self, channel: Channel) -> None:
        """
        Enter manual mode for the given channel's game.

        Args:
            channel: The channel that was manually selected by the user
        """
        if channel.game is None:
            logger.warning(f"Cannot enter manual mode: channel {channel.name} has no game")
            return

        self._manual_target_channel = channel
        self._manual_target_game = channel.game
        self._manual_mode_store.save(channel.game.name, channel.name)
        self._skipped_games.clear()
        logger.info(f"Entered manual mode for game: {channel.game.name}, channel: {channel.name}")

        # Broadcast manual mode change to GUI
        self.gui.broadcast_manual_mode_change(self.get_manual_mode_info())

    def exit_manual_mode(self, reason: str = "") -> None:
        """
        Exit manual mode and return to automatic channel selection.

        Args:
            reason: Optional reason for exiting manual mode (for logging)
        """
        if not self.is_manual_mode():
            return

        game_name = self._manual_target_game.name if self._manual_target_game else "Unknown"
        logger.info(
            f"Exiting manual mode for game: {game_name}. Reason: {reason or 'User requested'}"
        )

        self._manual_target_channel = None
        self._manual_target_game = None
        self._manual_mode_store.clear()

        # Broadcast manual mode change to GUI
        self.gui.broadcast_manual_mode_change(self.get_manual_mode_info())

        # Trigger channel switch to select new channel automatically
        self.change_state(State.CHANNEL_SWITCH)

    def _restore_manual_mode(self, channels: abc.Iterable[Channel]) -> None:
        """Re-enter the manual mode saved before the last restart, once channels are known."""
        saved, self._pending_manual_mode = self._pending_manual_mode, None
        if saved is None or self.is_manual_mode():
            return
        channel = ManualModeStore.find_channel(saved, channels)
        if channel is None:
            logger.info(f"Manual mode for {saved['game_name']} not restored: no channel available")
            self._manual_mode_store.clear()
            return
        logger.info(f"Restoring manual mode for {saved['game_name']}")
        self.enter_manual_mode(channel)

    def get_manual_mode_info(self) -> dict[str, Any]:
        """
        Get current manual mode status information.

        Returns:
            Dictionary with manual mode status including active state and game name
        """
        if self.is_manual_mode():
            return {
                "active": True,
                "game_name": self._manual_target_game.name if self._manual_target_game else "",
                "channel_name": self._manual_target_channel.name
                if self._manual_target_channel
                else "",
            }
        return {"active": False}

    def on_channel_update(
        self, channel: Channel, stream_before: Stream | None, stream_after: Stream | None
    ) -> None:
        """Delegate to MessageHandlerService."""
        self._message_handler_service.on_channel_update(channel, stream_before, stream_after)

    async def get_auth(self) -> _AuthState:
        """Get authentication state (validates token if needed)."""
        await self._auth_state.validate()
        return self._auth_state

    async def gql_request(self, ops: GQLRequest | list[GQLRequest]) -> JsonType | list[JsonType]:
        """
        Execute GraphQL request(s).

        Delegates to GQLClient for execution.
        """
        self._ensure_api_clients()
        assert self._gql_client is not None
        return await self._gql_client.request(ops)

    async def fetch_campaigns(
        self, campaigns_chunk: list[tuple[str, JsonType]]
    ) -> dict[str, JsonType]:
        """Delegate to InventoryService."""
        return await self._inventory_service.fetch_campaigns(campaigns_chunk)

    async def fetch_inventory(self) -> None:
        """Delegate to InventoryService."""
        await self._inventory_service.fetch_inventory()

    def get_active_campaign(self, channel: Channel | None = None) -> DropsCampaign | None:
        """Delegate to InventoryService."""
        return self._inventory_service.get_active_campaign(channel)

    async def get_live_streams(
        self, game: Game, *, limit: int = 20, drops_enabled: bool = True
    ) -> list[Channel]:
        """Delegate to ChannelService."""
        from src.services.daily_watch import remember_box_art  # noqa: PLC0415

        await remember_box_art(self, game)
        return await self._channel_service.get_live_streams(
            game, limit=limit, drops_enabled=drops_enabled
        )

    async def bulk_check_online(self, channels: abc.Iterable[Channel]):
        """Delegate to ChannelService."""
        await self._channel_service.bulk_check_online(channels)

    def _filter_wanted_campaigns(self, next_hour: datetime) -> list[Game]:
        """
        Filter campaigns to find wanted games based on settings and benefits.
        """
        wanted_games: list[Game] = []
        games_to_watch: list[str] = self.settings.games_to_watch
        mining_benefits: dict[str, bool] = self.settings.mining_benefits

        for game_name in games_to_watch:
            game_name_lower: str = game_name.lower()
            for campaign in self.inventory:
                game: Game = campaign.game
                if (
                    game.name.lower() == game_name_lower
                    and game not in wanted_games
                    and campaign.can_earn_within(next_hour)
                    and campaign.has_wanted_unclaimed_benefits(mining_benefits)
                ):
                    wanted_games.append(game)
                    break
        return wanted_games

    def _output_campaign_mapping(self, next_hour: datetime) -> None:
        logger.info("=== Active Campaigns Mapping ===")
        from collections import defaultdict

        game_campaign_map: dict[str, list[tuple[DropsCampaign, list[str]]]] = defaultdict(list)
        for campaign in self.inventory:
            if campaign.eligible and not campaign.finished:
                logger.info("eligible Campaign: %s - %s", campaign.name, campaign.game.name)
            if campaign.can_earn_within(next_hour):
                channel_names = []
                if campaign.allowed_channels:
                    channel_names = [ch.name for ch in campaign.allowed_channels]
                else:
                    channel_names = ["<directory>"]
                game_campaign_map[campaign.game.name].append((campaign, channel_names))
        for game_name in sorted(game_campaign_map.keys()):
            logger.debug(f"Game: {game_name}")
            for campaign, channel_list in game_campaign_map[game_name]:
                status_info = f"{'ACTIVE' if campaign.active else 'UPCOMING'}"
                ends_info = campaign.ends_at.astimezone().strftime("%Y-%m-%d %H:%M")
                channel_info = (
                    f"{len(channel_list)} channels"
                    if channel_list[0] != "<directory>"
                    else "directory"
                )
                logger.debug(f"  └─ Campaign: {campaign.name} [{status_info}] (ends: {ends_info})")
                logger.debug(f"     Channels: {channel_info}")
                if channel_list[0] != "<directory>" and len(channel_list) <= 10:
                    logger.debug(f"     └─ {', '.join(channel_list)}")
                elif channel_list[0] != "<directory>":
                    logger.debug(
                        f"     └─ {', '.join(channel_list[:10])} ... (+{len(channel_list) - 10} more)"
                    )
        logger.info("=== End Campaigns Mapping ===")
