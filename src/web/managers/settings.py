"""Settings manager for application configuration."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from src.config.reward_priority import RewardPriority
from src.i18n.translator import _
from src.models.game import Game
from src.services.daily_watch import clamp_minutes
from src.utils.string_utils import is_masked_proxy_url, mask_proxy_url


logger = logging.getLogger("TwitchDrops")


if TYPE_CHECKING:
    from src.config.settings import Settings
    from src.web.managers.broadcaster import WebSocketBroadcaster
    from src.web.managers.console import ConsoleOutputManager


class SettingsManager:
    """Manages application settings in the web interface.

    Provides access to and modification of user preferences including
    game priorities, proxy configuration, and UI preferences.
    """

    def __init__(
        self,
        broadcaster: WebSocketBroadcaster,
        settings: Settings,
        console: ConsoleOutputManager,
        on_change: Callable[[], None] | None = None,
        on_scheduler_change: Callable[[], None] | None = None,
        on_predictions_enable: Callable[[], None] | None = None,
        reload_debounce_seconds: float = 1.0,
    ):
        self._broadcaster = broadcaster
        self._settings = settings
        self._console = console
        self._on_change = on_change
        self._on_scheduler_change = on_scheduler_change
        self._on_predictions_enable = on_predictions_enable
        self._available_games: list[str] = []
        self._reload_debounce_seconds = reload_debounce_seconds
        # Debounces the on_change trigger (State.GAMES_UPDATE): a burst of saves —
        # e.g. auto_prioritize re-sorting once per campaign on reconnect, or a user
        # rapid-clicking a reorder button — used to fire one full
        # GAMES_UPDATE -> CHANNELS_CLEANUP -> CHANNELS_FETCH -> CHANNEL_SWITCH pass
        # per save (thermalux/QFTFHT, Discord, 2026-08-27: 13-19 saves inside one
        # second on every web client reconnect). change_state() overwrites
        # self._state unconditionally, so a save landing mid-pipeline restarts the
        # pass from scratch — repeated rapidly enough, the pipeline never reaches
        # CHANNEL_SWITCH and drop mining reads as permanently idle until the user
        # force-restarts the app. Coalesce bursts into a single trailing-edge call.
        self._reload_debounce_task: asyncio.Task | None = None

    def get_settings(self) -> dict[str, Any]:
        """Get current settings for display.

        Returns:
            Dictionary containing all user-configurable settings
        """
        settings = vars(self._settings).copy()
        settings["proxy"] = mask_proxy_url(settings.get("proxy") or "")
        # The helper key never leaves the server; the dashboard only learns that one is set.
        settings["integrity_helper_key_set"] = bool(settings.pop("integrity_helper_key", ""))
        return settings

    def get_languages(self) -> dict[str, Any]:
        """Get available languages and current selection.

        Returns:
            Dictionary with available languages and current language
        """
        return {
            "available": _.get_languages(),
            "current": _.current_language,
        }

    def _log_change(self, message: str):
        """Log setting change to both console and system logger."""
        self._console.print(message)

    def update_settings(self, settings_data: dict[str, Any]):
        """Update settings from user input.

        Args:
            settings_data: Dictionary of settings to update
        """
        should_trigger_update = False
        new_games = settings_data.get("games_to_watch")
        # With auto-prioritize the miner orders games by deadline itself, so a pure
        # reorder (the dashboard re-sorts on every visit) must not re-gather channels.
        reorder_only = (
            new_games is not None
            and getattr(self._settings, "auto_prioritize", False) is True
            and getattr(self._settings, "reward_priority_enabled", False) is not True
            and sorted(new_games) == sorted(self._settings.games_to_watch or [])
        )
        should_trigger_update |= self.check_and_update_setting(
            "games_to_watch", new_games, not reorder_only
        )
        should_trigger_update |= self.check_and_update_setting(
            "dark_mode", settings_data.get("dark_mode")
        )
        should_trigger_update |= self.check_and_update_setting(
            "language", settings_data.get("language"), False, self._set_language
        )
        should_trigger_update |= self.check_and_update_setting(
            "connection_quality", settings_data.get("connection_quality")
        )
        if "proxy" in settings_data:
            proxy_value = str(settings_data["proxy"]).strip() if settings_data["proxy"] else ""
            if is_masked_proxy_url(proxy_value):
                # The dashboard only ever sees the masked URL; echoing it back must
                # never replace the stored password with the mask.
                if proxy_value != mask_proxy_url(self._settings.proxy or ""):
                    logger.warning(
                        "Ignoring proxy update: the password is masked. "
                        "Enter the full proxy URL including the password to change it."
                    )
                proxy_value = None
            should_trigger_update |= self.check_and_update_setting(
                "proxy",
                proxy_value,
                True,
                lambda proxy: self._log_change("Proxy cleared") if proxy == "" else None,
            )
        # Set by hand, not via check_and_update_setting, which logs the new value.
        helper_key = (settings_data.get("integrity_helper_key") or "").strip()
        if helper_key:
            self._settings.integrity_helper_key = helper_key
        if settings_data.get("integrity_helper_url") is not None:
            self._settings.integrity_helper_url = settings_data["integrity_helper_url"].strip()
            if not self._settings.integrity_helper_url:
                self._settings.integrity_helper_key = ""  # clearing the URL switches the helper off
        should_trigger_update |= self.check_and_update_setting(
            "minimum_refresh_interval_minutes",
            settings_data.get("minimum_refresh_interval_minutes"),
        )
        should_trigger_update |= self.check_and_update_setting(
            "inventory_filters", settings_data.get("inventory_filters")
        )
        should_trigger_update |= self.check_and_update_setting(
            "inventory_list_view", settings_data.get("inventory_list_view")
        )
        self.check_and_update_setting("inventory_sort", settings_data.get("inventory_sort"))
        should_trigger_update |= self.check_and_update_setting(
            "mining_benefits", settings_data.get("mining_benefits"), True
        )
        self.check_and_update_setting(
            "claim_channel_points", settings_data.get("claim_channel_points")
        )
        self.check_and_update_setting(
            "idle_channels", settings_data.get("idle_channels")
        )
        self.check_and_update_setting(
            "idle_use_followed", settings_data.get("idle_use_followed")
        )
        self.check_and_update_setting(
            "idle_parallel", settings_data.get("idle_parallel")
        )
        self.check_and_update_setting(
            "preferred_games", settings_data.get("preferred_games")
        )
        # no reload: both are read again on the next daily watch minute
        self.check_and_update_setting("daily_watch_games", settings_data.get("daily_watch_games"))
        minutes = settings_data.get("daily_watch_minutes")
        self.check_and_update_setting(
            "daily_watch_minutes", None if minutes is None else clamp_minutes(minutes)
        )
        should_trigger_update |= self.check_and_update_setting(
            "priority_list_only", settings_data.get("priority_list_only"), True
        )
        should_trigger_update |= self.check_and_update_setting(
            "reward_priority_enabled", settings_data.get("reward_priority_enabled"), True
        )
        reward_priority = settings_data.get("reward_priority")
        if reward_priority is not None and RewardPriority.is_valid(reward_priority):
            should_trigger_update |= self.check_and_update_setting(
                "reward_priority", reward_priority, True
            )
        self.check_and_update_setting("scheduler_enabled", settings_data.get("scheduler_enabled"))
        self.check_and_update_setting("scheduler_start", settings_data.get("scheduler_start"))
        self.check_and_update_setting("scheduler_stop", settings_data.get("scheduler_stop"))
        scheduler_keys = ("scheduler_enabled", "scheduler_start", "scheduler_stop")
        if self._on_scheduler_change and any(k in settings_data for k in scheduler_keys):
            self._on_scheduler_change()
        self.check_and_update_setting(
            "discord_webhook_drops", settings_data.get("discord_webhook_drops")
        )
        self.check_and_update_setting(
            "discord_webhook_points", settings_data.get("discord_webhook_points")
        )
        self.check_and_update_setting(
            "discord_webhook_mentions", settings_data.get("discord_webhook_mentions")
        )
        self.check_and_update_setting(
            "discord_webhook_health", settings_data.get("discord_webhook_health")
        )
        should_trigger_update |= self.check_and_update_setting(
            "drop_name_blacklist", settings_data.get("drop_name_blacklist"), True
        )
        should_trigger_update |= self.check_and_update_setting(
            "blacklisted_drop_ids", settings_data.get("blacklisted_drop_ids"), True
        )
        should_trigger_update |= self.check_and_update_setting(
            "ignored_campaign_ids", settings_data.get("ignored_campaign_ids"), True
        )
        should_trigger_update |= self.check_and_update_setting(
            "allow_unknown_link", settings_data.get("allow_unknown_link"), True
        )
        should_trigger_update |= self.check_and_update_setting(
            "prefer_small_streamers", settings_data.get("prefer_small_streamers"), True
        )
        self.check_and_update_setting(
            "auto_prioritize", settings_data.get("auto_prioritize")
        )
        self.check_and_update_setting(
            "auto_add_linked", settings_data.get("auto_add_linked")
        )
        self.check_and_update_setting(
            "auto_add_excluded_games", settings_data.get("auto_add_excluded_games")
        )
        self.check_and_update_setting(
            "tab_counter_enabled", settings_data.get("tab_counter_enabled")
        )
        prev_predictions = self._settings.make_predictions
        self.check_and_update_setting(
            "make_predictions", settings_data.get("make_predictions")
        )
        if not prev_predictions and self._settings.make_predictions and self._on_predictions_enable:
            self._on_predictions_enable()
        self.check_and_update_setting(
            "bet_strategy", settings_data.get("bet_strategy")
        )
        self.check_and_update_setting(
            "bet_percentage", settings_data.get("bet_percentage")
        )
        self.check_and_update_setting(
            "bet_max_points", settings_data.get("bet_max_points")
        )
        self.check_and_update_setting(
            "bet_minimum_points", settings_data.get("bet_minimum_points")
        )
        self.check_and_update_setting(
            "bet_percentage_gap", settings_data.get("bet_percentage_gap")
        )
        self.check_and_update_setting(
            "bet_delay_seconds", settings_data.get("bet_delay_seconds")
        )
        self.check_and_update_setting(
            "prediction_channels", settings_data.get("prediction_channels")
        )
        self.check_and_update_setting(
            "channel_strategies", settings_data.get("channel_strategies")
        )
        self.check_and_update_setting(
            "claim_moments", settings_data.get("claim_moments")
        )
        self.check_and_update_setting(
            "irc_chat_presence", settings_data.get("irc_chat_presence")
        )
        self.check_and_update_setting(
            "irc_mention_notify", settings_data.get("irc_mention_notify")
        )

        self._settings.save()
        asyncio.create_task(self._broadcaster.emit("settings_updated", self.get_settings()))

        if should_trigger_update and self._on_change:
            self._trigger_reload_debounced()

    def _trigger_reload_debounced(self) -> None:
        """Coalesce rapid successive on_change triggers into a single call.

        Cancels any pending trigger and schedules a new one; only the last save
        in a burst actually causes a state change, instead of one per save.
        """
        if self._reload_debounce_task is not None and not self._reload_debounce_task.done():
            self._reload_debounce_task.cancel()
        self._reload_debounce_task = asyncio.create_task(self._debounced_reload())

    async def _debounced_reload(self) -> None:
        try:
            await asyncio.sleep(self._reload_debounce_seconds)
        except asyncio.CancelledError:
            return
        if self._on_change:
            self._on_change()

    def check_and_update_setting(
        self,
        key: str,
        new_value: Any,
        should_trigger_update: bool = False,
        action: Callable[[Any], None] = lambda x: None,
    ):
        if new_value is None or getattr(self._settings, key, None) == new_value:
            return False
        setattr(self._settings, key, new_value)
        shown = mask_proxy_url(new_value) if key == "proxy" else new_value
        self._log_change(f"Setting changed: {key} = {shown}")
        action(new_value)
        return should_trigger_update

    def _set_language(self, language: str):
        # Frontend sends "" when its own /api/languages fetch failed (dropdown falls
        # back to a "Failed to load languages" placeholder option, which then gets
        # submitted verbatim on the next save) — `_.set_language` raises ValueError
        # for anything not in the loaded language set, which used to propagate out
        # of check_and_update_setting and abort the whole settings-update request
        # (including any other, unrelated fields bundled in the same save).
        try:
            _.set_language(language)
        except ValueError:
            logger.warning(f"Ignoring unrecognized language setting: {language!r}")
            return
        # Notify clients that translations need to be reloaded
        asyncio.create_task(self._broadcaster.emit("language_changed", {"language": language}))

    def set_games(self, games: set[Game]):
        """Update the list of available games for settings panel.

        Args:
            games: Set of Game objects discovered from campaigns
        """
        # Store and broadcast available games for settings panel
        game_names = sorted([g.name for g in games])
        self._available_games = game_names
        asyncio.create_task(self._broadcaster.emit("games_available", {"games": game_names}))
