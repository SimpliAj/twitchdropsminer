// Twitch Drops Miner Web Client
// Socket.IO and API communication

const _accParam = new URLSearchParams(location.search).get('acc');
const ACC_NUM = _accParam ? parseInt(_accParam, 10) || 1 : 1;
const API_BASE = ACC_NUM > 1 ? `/acc${ACC_NUM}` : '';
const SOCKET_PATH = ACC_NUM > 1 ? `/acc${ACC_NUM}/socket.io` : '/socket.io';

function _todayStr() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
let _dailyPtsTotal = 0;
let _dailyPtsDate = _todayStr();
function getDailyPoints() {
    if (_dailyPtsDate !== _todayStr()) { _dailyPtsTotal = 0; _dailyPtsDate = _todayStr(); }
    return _dailyPtsTotal;
}
function addDailyPoints(n) {
    if (_dailyPtsDate !== _todayStr()) { _dailyPtsTotal = 0; _dailyPtsDate = _todayStr(); }
    _dailyPtsTotal += n;
    fetch(API_BASE + '/api/daily-points', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ total: _dailyPtsTotal }) }).catch(() => {});
}

// Global state
const state = {
    connected: false,
    paused: false,
    channels: {},
    campaigns: {},
    settings: {},
    settingsLoaded: false,  // guards saveSettings() from firing before real settings arrive
    currentDrop: null,
    countdownTimer: null,  // Track the active countdown timer
    translations: {},  // Store current translations
    sessionPoints: {},  // channel_login -> { balance, claimed }
    collapsedGameGroups: {},  // gameId -> boolean
    subscribedChannels: null,  // Set of lowercase logins the account is subscribed to, or null if not loaded yet
    followedChannels: null,  // Set of lowercase logins the account follows, or null if not loaded yet
    analyticsChannelFilter: _initialAnalyticsChannelFilter()  // 'all' | 'followed' | 'subscribed'
};

// Channel Points list / Points Over Time dropdown filter mode. Migrates the
// old 1.4.1 boolean toggle (tdm_analytics_subs_only): an explicit "off" (user
// had unticked "Subscribed channels only" to see everything) carries over to
// "all", but the previous default of subscribed-only is upgraded to "followed"
// — subscribing is a paid relationship that's empty for most accounts, while
// following is free and one click, so it actually has data to show.
function _initialAnalyticsChannelFilter() {
    const stored = localStorage.getItem('tdm_analytics_channel_filter');
    if (stored === 'all' || stored === 'followed' || stored === 'subscribed') return stored;
    if (localStorage.getItem('tdm_analytics_subs_only') === '0') return 'all';
    return 'followed';
}

// ==================== Local Drop Minutes Cache ====================
// Persists max seen current_minutes per drop ID to localStorage.
// Corrects Twitch API bugs where earned drops still show 0 minutes.
const _dropMinutesKey = 'tdm_drop_minutes_v1';
const _localDropMinutes = JSON.parse(localStorage.getItem(_dropMinutesKey) || '{}');

function updateLocalDropMinutes(dropId, minutes) {
    if (minutes > 0 && minutes > (_localDropMinutes[dropId] || 0)) {
        _localDropMinutes[dropId] = minutes;
        try { localStorage.setItem(_dropMinutesKey, JSON.stringify(_localDropMinutes)); } catch {}
    }
}

function getEffectiveMinutes(drop) {
    return Math.max(drop.current_minutes || 0, _localDropMinutes[drop.id] || 0);
}

// ==================== Version Checking ====================

async function fetchAndDisplayVersion() {
    try {
        const response = await fetch(API_BASE + '/api/version');
        if (!response.ok) throw new Error('Failed to fetch version');

        const data = await response.json();
        const versionElement = document.getElementById('current-version');
        if (versionElement) {
            let versionText = data.current_version;
            // Add (latest) indicator if we know the latest version and it matches
            if (data.latest_version && data.current_version === data.latest_version) {
                versionText += ' (latest)';
            }
            versionElement.textContent = versionText;

            // Translate footer version text
            const footerVersionText = document.getElementById('footer-version-text');
            if (footerVersionText && state.translations.gui?.footer) {
                const versionLabel = state.translations.gui.footer.version || 'Version:';
                // Preserve the span inside
                const span = footerVersionText.querySelector('span');
                footerVersionText.textContent = versionLabel + ' ';
                footerVersionText.appendChild(span);
            }
        }

        // Display update notification if available
        if (data.update_available && data.latest_version) {
            const updateIndicator = document.getElementById('footer-update-indicator');
            const latestVersionSpan = document.getElementById('latest-version');
            const updateLink = document.getElementById('footer-update-link');

            if (updateIndicator && latestVersionSpan && updateLink) {
                latestVersionSpan.textContent = data.latest_version;
                updateLink.href = '#';
                updateIndicator.style.display = 'inline-block';

                // Translate update message
                if (state.translations.gui?.footer) {
                    const updateLabel = state.translations.gui.footer.update_available || 'Update Available:';
                    const linkText = document.createTextNode(` ⚠ ${updateLabel} `);
                    const span = updateLink.querySelector('span');
                    updateLink.textContent = '';
                    updateLink.appendChild(linkText);
                    updateLink.appendChild(span);
                }

                // Self-update on click — show release notes first, then update
                updateLink.addEventListener('click', (e) => {
                    e.preventDefault();
                    showUpdateModal(data.release_notes || '(no release notes)', true, data.latest_version, data.install_type);
                });

                // Pop up once per new version when the dashboard or the app opens
                let seen = null;
                try { seen = localStorage.getItem('tdm-update-seen'); } catch (_) {}
                if (seen !== data.latest_version && !document.getElementById('update-log-modal')) {
                    showUpdateModal(data.release_notes || '(no release notes)', true, data.latest_version, data.install_type);
                }

                console.log(`Update available: ${data.latest_version} (current: ${data.current_version})`);
            }
        }
    } catch (error) {
        console.warn('Could not fetch version information:', error);
        // Set placeholder text if fetch fails
        const versionElement = document.getElementById('current-version');
        const loadingText = state.translations.gui?.footer?.loading || 'Loading...';
        if (versionElement && versionElement.textContent === loadingText) {
            versionElement.textContent = tr('gui.common.unknown', 'Unknown');
        }
    }
}

// Initialize Socket.IO connection
const socket = io({ path: SOCKET_PATH,
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: Infinity
});

// ==================== Socket.IO Event Handlers ====================

socket.on('connect', () => {
    console.log('Connected to server');
    state.connected = true;
    const connText = state.translations.gui?.websocket?.connected || 'Connected';
    const ci = document.getElementById('connection-indicator');
    ci.className = 'connected';
    const dot = ci.querySelector('.conn-dot');
    const txt = ci.querySelector('.conn-text');
    if (dot && txt) txt.textContent = ' ' + connText;
    else ci.textContent = '● ' + connText;
});

socket.on('disconnect', () => {
    console.log('Disconnected from server');
    state.connected = false;
    const disconnText = state.translations.gui?.websocket?.disconnected || 'Disconnected';
    const ci = document.getElementById('connection-indicator');
    ci.className = 'disconnected';
    const dot = ci.querySelector('.conn-dot');
    const txt = ci.querySelector('.conn-text');
    if (dot && txt) txt.textContent = ' ' + disconnText;
    else ci.textContent = '● ' + disconnText;
});

socket.on('initial_state', (data) => {
    console.log('Received initial state', data);
    if (data.status) updateStatus(data.status);

    // Batch update channels to prevent UI freezing
    if (data.channels) replaceChannels(data.channels);  // a full snapshot, stale ones must go

    // Batch update campaigns to prevent UI freezing
    if (data.campaigns) {
        data.campaigns.forEach(camp => {
            state.campaigns[camp.id] = camp;
        });
        renderInventory();
        // Keep availableGames in sync so Settings tab works immediately
        if (availableGames.size === 0) {
            availableGames = new Set(data.campaigns.map(c => c.game_name).filter(Boolean));
        }
    }

    // Batch update console logs
    if (data.console) {
        const consoleEl = document.getElementById('console-output');
        const fragment = document.createDocumentFragment();
        data.console.forEach(line => {
            const div = document.createElement('div');
            div.textContent = line;
            fragment.appendChild(div);
        });
        consoleEl.appendChild(fragment);
        consoleEl.scrollTop = consoleEl.scrollHeight;
        while (consoleEl.children.length > 1000) {
            consoleEl.removeChild(consoleEl.firstChild);
        }
    }

    if (data.settings) { updateSettingsUI(data.settings); autoCleanWantedQueue(); autoAddLinkedGames(); }
    if (data.login) updateLoginStatus(data.login);
    if (data.manual_mode) updateManualModeUI(data.manual_mode);
    if (data.paused !== undefined) updatePauseState(data.paused, data.paused_until);
    // Restore current drop progress if it exists
    if (data.current_drop) {
        updateDropProgress(data.current_drop);
    } else {
        clearDropProgress();
    }

    if (data.wanted_items) {
        renderWantedItems(data.wanted_items);
    }

    if (data.daily_points) {
        _dailyPtsTotal = data.daily_points.total || 0;
        updateStats();
    }

    if (data.channel_points_history) {
        Object.entries(data.channel_points_history).forEach(([login, balance]) => {
            if (!state.sessionPoints[login]) {
                state.sessionPoints[login] = { balance, claimed: 0 };
            }
        });
        renderPointsTracker();
    }

    if (data.watching_channel) {
        const login = data.watching_channel.login;
        if (data.watching_channel.game) setStatusGame(data.watching_channel.game);
        updateChannelPointsDisplay(login, null);
        // Proactively check cp_enabled for current channel
        fetch(API_BASE + `/api/channel-points/${login}`).then(r => r.json()).then(d => {
            if (!state.sessionPoints[login]) state.sessionPoints[login] = { balance: 0, claimed: 0 };
            state.sessionPoints[login].cpEnabled = d.cp_enabled !== false;
            if (d.balance) state.sessionPoints[login].balance = d.balance;
            updateChannelPointsDisplay(login, null);
            renderPointsTracker();
        }).catch(() => {});
    }

    // Resume last mode after 3s if not already in the right state
    if (data.last_mode === 'idle_watch') {
        const currentStatus = (data.status || '').toLowerCase();
        const alreadyIdle = currentStatus.includes('idle') || currentStatus.includes('💤');
        if (!alreadyIdle && (data.settings?.idle_channels?.length > 0 || data.settings?.idle_use_followed)) {
            setTimeout(() => {
                fetch(API_BASE + '/api/idle-watch/resume', { method: 'POST' }).catch(() => {});
            }, 1000);
        }
    }
});

socket.on('channel_points_update', (data) => {
    const login = data.channel_login;
    const balance = data.balance || 0;
    const claimed = data.claimed_amount || 0;
    if (!state.sessionPoints[login]) {
        state.sessionPoints[login] = { balance: 0, claimed: 0 };
    }
    const prev = state.sessionPoints[login].balance;
    // Track all earned points via balance diff (covers watch points + chest bonuses)
    if (prev > 0 && balance > prev) addDailyPoints(balance - prev);
    state.sessionPoints[login].balance = balance;
    state.sessionPoints[login].claimed += claimed;
    state.sessionPoints[login].lastSeen = Date.now();
    if (data.cp_enabled !== undefined) state.sessionPoints[login].cpEnabled = data.cp_enabled;
    updateChannelPointsDisplay(login, claimed);
    renderPointsTracker();
    updateStats();
});

socket.on('status_update', (data) => {
    updateStatus(data.status);
});

socket.on('console_output', (data) => {
    addConsoleLine(data.message);
});

socket.on('channel_add', (data) => {
    updateChannel(data);
});

socket.on('channel_update', (data) => {
    updateChannel(data);
});

socket.on('channel_remove', (data) => {
    removeChannel(data.id);
});

socket.on('channels_clear', () => {
    clearChannels();
});

socket.on('channels_batch_update', (data) => {
    replaceChannels(data.channels);
});

socket.on('channel_watching', (data) => {
    setWatchingChannel(data.id, data.game);
    if (data.login) {
        updateChannelPointsDisplay(data.login, null);
        fetch(API_BASE + `/api/channel-points/${data.login}`).then(r => r.json()).then(d => {
            if (!state.sessionPoints[data.login]) state.sessionPoints[data.login] = { balance: 0, claimed: 0 };
            state.sessionPoints[data.login].cpEnabled = d.cp_enabled !== false;
            if (d.balance) state.sessionPoints[data.login].balance = d.balance;
            state.sessionPoints[data.login].lastSeen = Date.now();
            updateChannelPointsDisplay(data.login, null);
            renderPointsTracker();
        }).catch(() => {});
    }
});

socket.on('channel_watching_clear', () => {
    clearWatchingChannel();
});

socket.on('drop_progress', (data) => {
    updateDropProgress(data);
    if (data.drop_id) {
        updateLocalDropMinutes(data.drop_id, data.current_minutes || 0);
        updateWantedProgress(data.drop_id, data.current_minutes);
    }
});

socket.on('drop_progress_stop', () => {
    clearDropProgress();
});

socket.on('campaign_add', (data) => {
    addCampaign(data);
});

socket.on('inventory_clear', () => {
    clearInventory();
});

socket.on('inventory_batch_update', (data) => {
    // Replace all campaigns atomically to prevent flickering
    state.campaigns = {};
    data.campaigns.forEach(camp => {
        state.campaigns[camp.id] = camp;
    });
    renderInventory();
    autoAddLinkedGames();
});

socket.on('drop_update', (data) => {
    updateLocalDropMinutes(data.drop.id, data.drop.current_minutes || 0);
    updateDrop(data.campaign_id, data.drop);
    updateWantedProgress(data.drop.id, data.drop.current_minutes);
    autoAddLinkedGames();
});

socket.on('login_required', () => {
    // No-op on its own: login_status (login_helper / status text) drives the panel.
});

socket.on('login_status', (data) => {
    updateLoginStatus(data);
});

socket.on('settings_updated', (data) => {
    updateSettingsUI(data);
});

socket.on('games_available', (data) => {
    state.availableGames = data.games;
});

socket.on('theme_change', (data) => {
    if (data.dark_mode) {
        document.body.classList.add('dark-mode');
    } else {
        document.body.classList.remove('dark-mode');
    }
});

socket.on('notification', (data) => {
    const pushToggle = document.getElementById('push-enabled-toggle');
    if (!pushToggle?.checked) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;

    const title = data.title || 'Drop Claimed!';
    const body = data.message || '';
    const icon = data.image_url || '/static/icon.png';
    new Notification(title, { body, icon });
});

socket.on('campaign_end_alert', (campaigns) => {
    const pushToggle = document.getElementById('push-enabled-toggle');
    if (!pushToggle?.checked) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;

    for (const c of campaigns) {
        new Notification(tr('gui.settings.campaign_end_notification', '⏰ Campaign ending in ~{hours}h', { hours: c.hours_left }), {
            body: `${c.name} — ${c.game} (${dropsLeftText(c.remaining_drops)})`,
        });
    }
});

socket.on('health_alert', (data) => {
    const pushToggle = document.getElementById('push-enabled-toggle');
    if (!pushToggle?.checked) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const key = `gui.health.${data.issue}${data.resolved ? '_resolved' : ''}`;
    const fallback = {
        login: '⚠️ Twitch login is waiting',
        login_resolved: '✅ Twitch login completed',
        stall: '⚠️ Mining stalled — no watch for 15+ minutes',
        stall_resolved: '✅ Mining is running again',
    }[`${data.issue}${data.resolved ? '_resolved' : ''}`] || data.issue;
    new Notification(tr(key, fallback), { body: data.label });
});

socket.on('attention_required', (data) => {
    if (data.sound) {
        // Play notification sound
        const audio = new Audio('/static/notification.mp3');
        audio.play().catch(() => { });
    }
    // Flash title
    flashTitle();
});

socket.on('manual_mode_update', (data) => {
    updateManualModeUI(data);
});

socket.on('language_changed', (data) => {
    console.log('Language changed to:', data.language);
    fetchAndApplyTranslations();
});

socket.on('wanted_items_update', (data) => {
    renderWantedItems(data);
});

socket.on('prediction_result', (data) => {
    // On WIN: balance update adds full payout (bet+profit). Subtract bet so daily pts shows net profit only.
    if (data.result === 'WIN' || data.result === 'REFUNDED') addDailyPoints(-(data.points_bet || 0));
});

socket.on('pause_state', function(data) {
    updatePauseState(data.paused, data.paused_until);
});

// ==================== UI Update Functions ====================

function twitchChannelUrl(login) {
    return 'https://www.twitch.tv/' + encodeURIComponent(login);
}

// Turn an element into a link to the channel's Twitch page (safe DOM, no innerHTML).
function setChannelLink(el, login) {
    el.textContent = login;
    if (!login) { el.removeAttribute('href'); return; }
    el.href = twitchChannelUrl(login);
    el.target = '_blank';
    el.rel = 'noopener noreferrer';
    el.classList.add('channel-link');
    el.onclick = (e) => e.stopPropagation();
}

function updateChannelPointsDisplay(login, claimedAmount) {
    const channelEl = document.getElementById('channel-points-channel');
    const balanceEl = document.getElementById('channel-points-balance');
    const claimedEl = document.getElementById('channel-points-claimed');
    if (!channelEl || !balanceEl) return;

    const pts = state.sessionPoints[login];
    setChannelLink(channelEl, login);
    const cpDisabled = pts && pts.cpEnabled === false;
    balanceEl.textContent = cpDisabled
        ? tr('gui.analytics.cp_disabled', 'No Points')
        : tr('gui.common.points_short', '{points} pts', { points: pts ? pts.balance.toLocaleString() : 0 });
    balanceEl.style.color = cpDisabled ? '#8991A6' : '';

    if (claimedAmount && claimedEl) {
        claimedEl.textContent = '+' + tr('gui.common.points_short', '{points} pts', { points: claimedAmount.toLocaleString() });
        claimedEl.style.opacity = '1';
        setTimeout(() => { claimedEl.style.opacity = '0'; }, 3000);
    }
}

function renderPointsTracker() {
    const section = document.getElementById('points-tracker-section');
    const list = document.getElementById('points-tracker-list');
    if (!section || !list) return;

    const entries = Object.entries(state.sessionPoints);
    if (entries.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    list.replaceChildren();
    entries
        .sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0))
        .slice(0, 3)
        .forEach(([login, data]) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;justify-content:space-between;padding:2px 0;font-size:0.85rem;';
            const nameEl = document.createElement('span');
            nameEl.style.display = 'flex';nameEl.style.alignItems = 'center';nameEl.style.gap = '5px';
            const nameTxt = document.createElement('a');
            setChannelLink(nameTxt, login);
            nameTxt.style.color = '#A970FF';
            nameEl.appendChild(nameTxt);
            if (data.cpEnabled === false) {
                const badge = document.createElement('span');
                badge.textContent = tr('gui.analytics.cp_disabled', 'No Points');
                badge.style.cssText = 'font-size:0.7rem;background:#262B38A4A;color:#8991A6;padding:1px 5px;border-radius:4px;';
                nameEl.appendChild(badge);
            }
            const ptsEl = document.createElement('span');
            ptsEl.textContent = data.cpEnabled === false ? '—' : tr('gui.common.points_short', '{points} pts', { points: data.balance.toLocaleString() });
            row.appendChild(nameEl);
            row.appendChild(ptsEl);
            list.appendChild(row);
        });
    renderChannelPointsTab();
}


// ==================== Drop History ====================
async function loadStats() {
    try {
        const resp = await fetch(API_BASE + '/api/stats');
        const data = await resp.json();

        // Summary
        document.getElementById('stats-total').textContent = data.total_claims;
        document.getElementById('stats-games').textContent = data.by_game.length;
        const totalCp = Object.values(state.sessionPoints || {}).reduce((s, v) => s + (v.balance || 0), 0);
        document.getElementById('stats-last').textContent = totalCp > 0
            ? totalCp.toLocaleString()
            : '—';

        // By game bars
        const maxCount = data.by_game[0]?.count || 1;
        const gameContainer = document.getElementById('stats-by-game');
        gameContainer.textContent = '';
        for (const { game, count } of data.by_game) {
            const pct = Math.round((count / maxCount) * 100);
            const row = document.createElement('div');
            row.className = 'stats-game-bar';
            const label = document.createElement('span');
            label.className = 'stats-game-bar-label';
            label.title = game;
            label.textContent = game;
            const track = document.createElement('div');
            track.className = 'stats-game-bar-track';
            const fill = document.createElement('div');
            fill.className = 'stats-game-bar-fill';
            fill.style.width = pct + '%';
            track.appendChild(fill);
            const countEl = document.createElement('span');
            countEl.className = 'stats-game-bar-count';
            countEl.textContent = count;
            row.appendChild(label);
            row.appendChild(track);
            row.appendChild(countEl);
            gameContainer.appendChild(row);
        }


    } catch (e) {
        console.error('Failed to load stats:', e);
    }
}

let dropHistoryFullList = [];
let dropHistoryPage = 1;

async function loadDropHistory() {
    try {
        const resp = await fetch(API_BASE + "/api/drops-history");
        const data = await resp.json();
        dropHistoryFullList = data || [];
        dropHistoryPage = 1;
        renderDropHistory(dropHistoryFullList);
    } catch (e) { console.error("Failed to load drop history", e); }
}

function renderDropHistory(drops) {
    const emptyEl = document.getElementById("history-empty");
    const listEl = document.getElementById("history-list");
    const summaryEl = document.getElementById("history-summary");
    if (!emptyEl || !listEl) return;
    if (!drops || drops.length === 0) {
        emptyEl.style.display = "block";
        listEl.style.display = "none";
        if (summaryEl) summaryEl.textContent = "";
        renderPager(document.getElementById("history-pager"), 0, HISTORY_PAGE_SIZE, 1, () => {});
        return;
    }
    const today = new Date().toDateString();
    const todayCount = drops.filter(d => new Date(d.timestamp).toDateString() === today).length;
    emptyEl.style.display = "none";
    listEl.style.display = "block";
    if (summaryEl) summaryEl.textContent = tr('gui.analytics.history_summary', '{total} total · {today} today', { total: drops.length, today: todayCount });
    listEl.replaceChildren();

    listEl.style.cssText = 'scrollbar-width:thin;scrollbar-color:var(--border-color) transparent;';

    // Group by date (current page only)
    const pageStart = (dropHistoryPage - 1) * HISTORY_PAGE_SIZE;
    const pageDrops = drops.slice(pageStart, pageStart + HISTORY_PAGE_SIZE);
    const groups = new Map();
    pageDrops.forEach(drop => {
        const ts = new Date(drop.timestamp);
        const dateKey = ts.toLocaleDateString("de-AT", { day:"2-digit", month:"2-digit", year:"numeric" });
        if (!groups.has(dateKey)) groups.set(dateKey, []);
        groups.get(dateKey).push({ ...drop, ts });
    });

    groups.forEach((dayDrops, dateKey) => {
        // Date header
        const dateHeader = document.createElement('div');
        dateHeader.style.cssText = 'font-size:0.7rem;font-weight:600;letter-spacing:0.07em;text-transform:uppercase;color:var(--text-secondary);padding:10px 4px 4px;border-bottom:1px solid var(--border-color);margin-bottom:2px;position:sticky;top:0;background:var(--bg-primary,#12151D);z-index:1;';
        const isToday = new Date(dayDrops[0].ts).toDateString() === today;
        dateHeader.textContent = isToday ? `Today — ${dateKey}` : dateKey;
        listEl.appendChild(dateHeader);

        dayDrops.forEach(drop => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 4px;border-radius:4px;transition:background 0.1s;min-width:0;cursor:pointer;';
            row.addEventListener('mouseover', () => row.style.background = 'rgba(255,255,255,0.04)');
            row.addEventListener('mouseout', () => row.style.background = '');
            row.addEventListener('click', () => showRewardModal({
                name: drop.drop,
                benefits: drop.image_url ? [{ name: drop.reward, image_url: drop.image_url }] : [{ name: drop.reward }]
            }));

            // Item image (28×28)
            const imgWrap = document.createElement('div');
            imgWrap.style.cssText = 'width:28px;height:28px;border-radius:4px;overflow:hidden;flex-shrink:0;background:var(--bg-secondary);display:flex;align-items:center;justify-content:center;font-size:0.85rem;';
            if (drop.image_url) {
                const img = document.createElement('img');
                img.src = drop.image_url;
                img.style.cssText = 'width:100%;height:100%;object-fit:cover;';
                img.onerror = () => { imgWrap.textContent = '🎁'; };
                imgWrap.appendChild(img);
            } else {
                imgWrap.textContent = '🎁';
            }
            row.appendChild(imgWrap);

            // Time
            const timeEl = document.createElement('span');
            timeEl.textContent = drop.ts.toLocaleTimeString("de-AT", { hour:"2-digit", minute:"2-digit" });
            timeEl.style.cssText = 'font-size:0.75rem;color:var(--text-secondary);white-space:nowrap;flex-shrink:0;font-variant-numeric:tabular-nums;width:36px;';
            row.appendChild(timeEl);

            // Game tag
            const gameEl = document.createElement('span');
            gameEl.textContent = drop.game;
            gameEl.style.cssText = 'font-size:0.72rem;color:var(--ore);font-weight:600;white-space:nowrap;flex-shrink:0;max-width:120px;overflow:hidden;text-overflow:ellipsis;';
            row.appendChild(gameEl);

            // Drop name (fills space)
            const dropNameEl = document.createElement('span');
            dropNameEl.textContent = drop.drop;
            dropNameEl.style.cssText = 'flex:1;font-size:0.82rem;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;';
            row.appendChild(dropNameEl);

            // Reward badge
            const rewardEl = document.createElement('span');
            rewardEl.className = 'reward-pill';
            rewardEl.textContent = drop.reward;
            rewardEl.style.cssText = 'flex-shrink:0;max-width:160px;overflow:hidden;text-overflow:ellipsis;';
            row.appendChild(rewardEl);

            listEl.appendChild(row);
        });
    });

    renderPager(document.getElementById("history-pager"), drops.length, HISTORY_PAGE_SIZE, dropHistoryPage, (page) => {
        dropHistoryPage = page;
        renderDropHistory(dropHistoryFullList);
    });
}

const HISTORY_PAGE_SIZE = 50;

function renderPager(containerEl, totalItems, pageSize, currentPage, onPageChange) {
    if (!containerEl) return;
    containerEl.replaceChildren();
    containerEl.style.cssText = '';
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    if (totalPages <= 1) return;
    containerEl.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:10px;padding:10px 0;font-size:0.8rem;color:var(--text-secondary,#8991A6);';

    const prevBtn = document.createElement('button');
    prevBtn.textContent = tr('gui.common.prev', '‹ Prev');
    prevBtn.className = 'secondary-btn';
    prevBtn.disabled = currentPage <= 1;
    prevBtn.addEventListener('click', () => onPageChange(currentPage - 1));

    const label = document.createElement('span');
    label.textContent = tr('gui.common.page_of', 'Page {page} of {total}', { page: currentPage, total: totalPages });

    const nextBtn = document.createElement('button');
    nextBtn.textContent = tr('gui.common.next', 'Next ›');
    nextBtn.className = 'secondary-btn';
    nextBtn.disabled = currentPage >= totalPages;
    nextBtn.addEventListener('click', () => onPageChange(currentPage + 1));

    containerEl.appendChild(prevBtn);
    containerEl.appendChild(label);
    containerEl.appendChild(nextBtn);
}

// ==================== Stats Widget ====================
async function updateStats() {
    const el = document.getElementById("stat-points-session");
    if (el) el.textContent = getDailyPoints().toLocaleString();
    try {
        const resp = await fetch(API_BASE + "/api/drops-history");
        const drops = await resp.json();
        const today = new Date().toDateString();
        const todayCount = drops.filter(d => new Date(d.timestamp).toDateString() === today).length;
        const todayEl = document.getElementById("stat-drops-today");
        if (todayEl) todayEl.textContent = todayCount;
    } catch(e) {}
    try {
        const statsResp = await fetch(API_BASE + "/api/stats");
        const stats = await statsResp.json();
        const totalEl = document.getElementById("stat-drops-total");
        if (totalEl) totalEl.textContent = stats.total_claims;
    } catch(e) {}
}

function toggleConsole() {
    const output = document.getElementById('console-output');
    const toggle = document.getElementById('console-toggle');
    if (!output || !toggle) return;
    const isExpanded = toggle.getAttribute('aria-expanded') === 'true';
    output.style.display = isExpanded ? 'none' : 'block';
    toggle.setAttribute('aria-expanded', isExpanded ? 'false' : 'true');
}

function renderChannelPointsTab() {
    const emptyEl = document.getElementById('cp-tab-empty');
    const listEl = document.getElementById('cp-tab-list');
    const summaryEl = document.getElementById('cp-tab-summary');
    if (!emptyEl || !listEl) return;

    let entries = Object.entries(state.sessionPoints).sort((a, b) => b[1].balance - a[1].balance);
    const totalTracked = entries.length;
    const filterMode = state.analyticsChannelFilter;
    if (filterMode === 'followed' && state.followedChannels) {
        entries = entries.filter(([login]) => state.followedChannels.has(login.toLowerCase()));
    } else if (filterMode === 'subscribed' && state.subscribedChannels) {
        entries = entries.filter(([login]) => state.subscribedChannels.has(login.toLowerCase()));
    }
    if (entries.length === 0) {
        emptyEl.style.display = 'block';
        const a = state.translations?.gui?.analytics || {};
        if (filterMode === 'followed' && totalTracked > 0) {
            emptyEl.textContent = (a.no_followed_channels || 'No followed channels among the {count} tracked. Switch to "All" to see everything.').replace('{count}', totalTracked);
        } else if (filterMode === 'subscribed' && totalTracked > 0) {
            emptyEl.textContent = (a.no_subscribed_channels || 'No subscribed channels among the {count} tracked. Switch to "All" to see everything.').replace('{count}', totalTracked);
        } else {
            emptyEl.textContent = a.no_channel_points || 'No channel points data yet. Points are recorded while watching channels.';
        }
        listEl.style.display = 'none';
        if (summaryEl) summaryEl.textContent = '';
        return;
    }

    emptyEl.style.display = 'none';
    listEl.style.display = 'block';

    const totalBalance = entries.reduce((s, [, d]) => s + (d.balance || 0), 0);
    const totalClaimed = entries.reduce((s, [, d]) => s + (d.claimed || 0), 0);
    if (summaryEl) {
        summaryEl.textContent = tr('gui.analytics.cp_summary', '{channels} channels · {points} pts total', { channels: entries.length, points: totalBalance.toLocaleString() })
            + (totalClaimed > 0 ? tr('gui.analytics.cp_summary_session', ' · +{points} session', { points: totalClaimed.toLocaleString() }) : '');
    }

    listEl.replaceChildren();
    listEl.style.cssText = 'scrollbar-width:thin;scrollbar-color:var(--border-color) transparent;';

    entries.forEach(([login, data], idx) => {
        const isTop = idx === 0;
        const row = document.createElement('div');
        row.style.cssText = `display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:5px;cursor:pointer;transition:background 0.1s;${isTop ? 'background:rgba(145,71,255,0.07);' : ''}`;
        row.addEventListener('mouseover', () => row.style.background = 'rgba(191,148,255,0.14)');
        row.addEventListener('mouseout', () => row.style.background = isTop ? 'rgba(145,71,255,0.07)' : '');
        row.addEventListener('click', () => window.open(twitchChannelUrl(login), '_blank', 'noopener'));

        const rankEl = document.createElement('span');
        rankEl.textContent = isTop ? '👑' : `${idx + 1}`;
        rankEl.style.cssText = `font-size:${isTop ? '0.85rem' : '0.72rem'};color:var(--text-secondary);width:22px;text-align:center;flex-shrink:0;`;
        row.appendChild(rankEl);

        const nameEl = document.createElement('a');
        setChannelLink(nameEl, login);
        nameEl.style.cssText = `flex:1;font-size:0.88rem;font-weight:${isTop ? '600' : '400'};color:${isTop ? 'var(--ore)' : 'var(--text-primary)'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
        row.appendChild(nameEl);

        if (data.claimed > 0) {
            const badge = document.createElement('span');
            badge.className = 'reward-pill';
            badge.textContent = `+${data.claimed.toLocaleString()}`;
            badge.style.cssText = 'flex-shrink:0;';
            row.appendChild(badge);
        }

        const ptsEl = document.createElement('span');
        ptsEl.textContent = tr('gui.common.points_short', '{points} pts', { points: (data.balance || 0).toLocaleString() });
        ptsEl.style.cssText = `font-size:0.85rem;font-weight:600;color:${isTop ? 'var(--ore)' : 'var(--text-primary)'};white-space:nowrap;flex-shrink:0;`;
        row.appendChild(ptsEl);

        listEl.appendChild(row);
    });
}

const _BASE_TITLE = document.title;
let _lastActiveCampaignCount = 0;

// false for ignored campaigns, blacklisted games and games left out of a non-empty Games to Watch
function campaignIsMined(c) {
    const name = (c.game_name || '').toLowerCase();
    if ((state.settings.ignored_campaign_ids || []).includes(c.id)) return false;
    if ((state.settings.auto_add_excluded_games || []).some(g => g.toLowerCase() === name)) return false;
    if (c._keepWatch) return true;  // inventory filter: only ignored/blacklisted count, not skipped
    const watch = state.settings.games_to_watch || [];
    return watch.length === 0 || watch.some(g => g.toLowerCase() === name);
}

function updateTitleBadge(count) {
    _lastActiveCampaignCount = count;
    const enabled = state.settings?.tab_counter_enabled !== false;
    document.title = (enabled && count > 0) ? `(${count}) ${_BASE_TITLE}` : _BASE_TITLE;
}

function updateStatus(status) {
    document.getElementById('status-text').textContent = status;
    // Keep the "Game:" line only while watching. Besides the English text and
    // the 💤 idle marker, also recognise the translated "watching" statuses.
    const st = state.translations?.status || {};
    const watchingPrefixes = [st.watching, st.idle_watching, st.idle]
        .filter(Boolean).map(text => text.split('{')[0].trim()).filter(Boolean);
    const isWatching = /watching/i.test(status) || status.includes('💤')
        || watchingPrefixes.some(prefix => status.includes(prefix));
    if (!isWatching) setStatusGame(null);
    updateQCButtons(status);
    refreshTitleBadge();
}

// Tab counter: drops that will still be mined (linked, active, not ignored/blacklisted/skipped, not sub-only, not blocked).
// Recomputed when status, inventory or settings change, so it's right as soon as the inventory has loaded.
function refreshTitleBadge() {
    const remainingDrops = Object.values(state.campaigns || {}).reduce((sum, c) => {
        const { active } = getCampaignStatus(c);
        if (!active || !c.linked || !campaignIsMined(c)) return sum;
        return sum + (c.drops || []).filter(d => !d.is_claimed && !(d.required_subs > 0) && !isDropBlocked(d)).length;
    }, 0);
    updateTitleBadge(remainingDrops);
}

function updateQCButtons(status) {
    const isIdleWatching = /idle watching/i.test(status) || status.includes('💤');
    const isMining = state.currentDrop !== null;

    const checkBtn = document.getElementById('qc-check-drops-btn');
    const switchBtn = document.getElementById('qc-switch-btn');
    const skipBtn = document.getElementById('qc-skip-btn');
    // Labels come from the language file; English literals are only a fallback
    // for language files that predate these keys.
    const qc = state.translations?.gui?.quick_controls || {};

    // "Start Drop Mining" button
    if (checkBtn) {
        const strong = checkBtn.querySelector('strong');
        const small = checkBtn.querySelector('small');
        checkBtn.classList.remove('qc-btn--active', 'qc-btn--active-green');
        if (isMining) {
            // Actively mining a drop → green
            checkBtn.classList.add('qc-btn--active-green');
            if (strong) strong.textContent = qc.mining_active_label || 'Drop Mining Active';
            if (small) small.textContent = qc.mining_active_desc || 'Currently farming drops';
        } else if (isIdleWatching) {
            // Idle-watching → purple, action is start mining
            checkBtn.classList.add('qc-btn--active');
            if (strong) strong.textContent = qc.check_drops_label || 'Start Drop Mining';
            if (small) small.textContent = qc.check_drops_desc || 'Stop idle, search for drops now';
        } else {
            if (strong) strong.textContent = qc.check_drops_label || 'Start Drop Mining';
            if (small) small.textContent = qc.check_drops_desc_default || 'Search for active drops';
        }
    }

    // "Switch Channel" — only visible when idle-watching
    if (switchBtn) {
        switchBtn.style.display = isIdleWatching ? '' : 'none';
        switchBtn.classList.toggle('qc-btn--active', isIdleWatching);
    }

    // "Start Idle Watch" — visible when NOT idle-watching and idle channels configured
    const idleBtn = document.getElementById('qc-idle-btn');
    const hasIdleChannels = (state.settings?.idle_channels?.length > 0) || state.settings?.idle_use_followed;
    if (idleBtn) {
        idleBtn.style.display = (!isIdleWatching && hasIdleChannels) ? '' : 'none';
    }

    // "Skip Current Game" — shown + highlighted yellow when actively mining
    if (skipBtn && skipBtn.style.display !== 'none') {
        skipBtn.classList.add('qc-btn--active-warn');
        skipBtn.classList.remove('qc-btn--active');
        const strong = skipBtn.querySelector('strong');
        const small = skipBtn.querySelector('small');
        if (strong) strong.textContent = qc.skip_label || 'Skip Game';
        if (small) small.textContent = qc.skip_desc || 'End this drop, find next game';
    } else if (skipBtn) {
        skipBtn.classList.remove('qc-btn--active-warn', 'qc-btn--active');
    }

    // Odd number of visible buttons leaves a lone item stranded in a half-width
    // column on its own row — stretch it to the full row width instead.
    const row = document.querySelector('.quick-controls-row');
    if (row) {
        const visibleBtns = Array.from(row.querySelectorAll('.qc-btn')).filter(b => b.style.display !== 'none');
        visibleBtns.forEach(b => b.classList.remove('qc-btn--span-full'));
        if (visibleBtns.length % 2 === 1) {
            visibleBtns[visibleBtns.length - 1].classList.add('qc-btn--span-full');
        }
    }
}

function addConsoleLine(message) {
    addConsoleLineRaw(message);
}

function addConsoleLineRaw(line) {
    const console = document.getElementById('console-output');
    const div = document.createElement('div');
    div.textContent = line;
    console.appendChild(div);
    // Auto-scroll to bottom
    console.scrollTop = console.scrollHeight;
    // Limit lines
    while (console.children.length > 1000) {
        console.removeChild(console.firstChild);
    }
}

function updateChannel(channelData) {
    state.channels[channelData.id] = channelData;
    renderChannels();
}

function removeChannel(channelId) {
    delete state.channels[channelId];
    renderChannels();
}

function replaceChannels(channels) {
    state.channels = Object.fromEntries(channels.map(channel => [channel.id, channel]));
    renderChannels();
}

function clearChannels() {
    replaceChannels([]);
}

function setWatchingChannel(channelId, gameOverride) {
    Object.values(state.channels).forEach(ch => ch.watching = false);
    if (state.channels[channelId]) {
        state.channels[channelId].watching = true;
    }
    const game = (state.channels[channelId] && state.channels[channelId].game) || gameOverride;
    setStatusGame(game);
    renderChannels();
}

function clearWatchingChannel() {
    Object.values(state.channels).forEach(ch => ch.watching = false);
    renderChannels();
}

function renderChannels() {
    const container = document.getElementById('channels-list');
    container.innerHTML = '';

    const t = state.translations;
    const channels = Object.values(state.channels);
    if (channels.length === 0) {
        const emptyMsg = t.gui?.channels?.no_channels || 'No channels tracked yet...';
        container.replaceChildren(
            makeElement('p', { class: 'empty-message' }, emptyMsg),
        );
        return;
    }

    // Get the games to watch list from settings
    const gamesToWatch = state.settings.games_to_watch || [];
    const gamesToWatchSet = new Set(gamesToWatch);

    // Filter channels to only include those playing games in the watch list
    const filteredChannels = channels.filter(channel => {
        const gameName = channel.game;
        // Include channels if: they have a game AND it's in the watch list
        // OR if the watch list is empty (show all)
        return gamesToWatch.length === 0 || (gameName && gamesToWatchSet.has(gameName));
    });

    if (filteredChannels.length === 0) {
        const emptyMsg = t.gui?.channels?.no_channels_for_games || 'No channels found for selected games...';
        container.replaceChildren(
            makeElement('p', { class: 'empty-message' }, emptyMsg),
        );
        return;
    }

    // Group channels by game
    const gameGroups = {};
    filteredChannels.forEach(channel => {
        const gameName = channel.game || 'No Game';
        const gameId = channel.game_id || 'no-game';
        const gameIcon = channel.game_icon;

        if (!gameGroups[gameId]) {
            gameGroups[gameId] = {
                name: gameName,
                icon: null,
                channels: []
            };
        }
        if (!gameGroups[gameId].icon && gameIcon) gameGroups[gameId].icon = gameIcon;
        gameGroups[gameId].channels.push(channel);
    });

    // Campaign art is the real cover; the channel icon can be Twitch's grey placeholder.
    Object.entries(gameGroups).forEach(([gameId, group]) => {
        const camp = Object.values(state.campaigns).find(c =>
            c.game_box_art_url && c.game_name && c.game_name.toLowerCase() === group.name.toLowerCase()
        );
        if (camp) group.icon = camp.game_box_art_url;
    });

    // Sort games: prioritize games with watching channels, then by total viewers
    const sortedGames = Object.entries(gameGroups).sort(([idA, groupA], [idB, groupB]) => {
        const hasWatchingA = groupA.channels.some(ch => ch.watching);
        const hasWatchingB = groupB.channels.some(ch => ch.watching);

        if (hasWatchingA !== hasWatchingB) return hasWatchingB ? 1 : -1;

        // Sum total viewers for each game
        const totalViewersA = groupA.channels.reduce((sum, ch) => sum + (ch.viewers || 0), 0);
        const totalViewersB = groupB.channels.reduce((sum, ch) => sum + (ch.viewers || 0), 0);

        return totalViewersB - totalViewersA;
    });

    const firstGameId = sortedGames[0]?.[0];

    // Render each game group
    sortedGames.forEach(([gameId, group]) => {
        // Create game header
        const gameHeader = document.createElement('div');
        gameHeader.className = 'game-group-header';

        const channelCount = group.channels.length;
        const totalViewers = group.channels.reduce((sum, ch) => sum + (ch.viewers || 0), 0);

        const channelText = pluralForm(channelCount,
            t.gui?.channels?.channel_count || 'channel',
            t.gui?.channels?.channel_count_few,
            t.gui?.channels?.channel_count_plural || 'channels');
        const viewersText = pluralForm(totalViewers,
            t.gui?.channels?.viewer_singular || 'viewer',
            t.gui?.channels?.viewers_few,
            t.gui?.channels?.viewers || 'viewers');

        const isCollapsed = gameId in state.collapsedGameGroups
            ? state.collapsedGameGroups[gameId]
            : gameId !== firstGameId;

        // Wrap in WQ-style card
        const card = document.createElement('div');
        card.className = 'ch-game-card' + (isCollapsed ? '' : ' ch-game-card--open');
        if (group.icon) {
            const coverUrl = group.icon.replace('{width}', '40').replace('{height}', '53');
            card.style.setProperty('--ch-cover', `url('${coverUrl}')`);
            card.classList.add('has-cover');
        }

        gameHeader.className = 'ch-game-header';
        gameHeader.style.cursor = 'pointer';
        gameHeader.onclick = () => {
            state.collapsedGameGroups[gameId] = !isCollapsed;
            renderChannels();
        };

        if (group.icon) {
            gameHeader.appendChild(makeImageElement(group.icon.replace('{width}', '40').replace('{height}', '53'), group.name, 'game-icon'));
        }
        gameHeader.appendChild(makeElement('div', { class: 'game-group-info' }, null, el => {
            el.appendChild(makeElement('div', { class: 'game-group-name' }, group.name));
            el.appendChild(makeElement('div', { class: 'game-group-stats' }, `${channelCount} ${channelText} • ${totalViewers.toLocaleString()} ${viewersText}`));
            if (isCollapsed) {
                // Preview the top channels so a collapsed row still carries useful
                // info instead of just a summary count — makes use of the row's
                // width instead of leaving it empty.
                const previewNames = [...group.channels]
                    .sort((a, b) => (b.viewers || 0) - (a.viewers || 0))
                    .slice(0, 3)
                    .map(ch => ch.name);
                const extra = channelCount - previewNames.length;
                const previewText = previewNames.join(', ') + (extra > 0 ? ` +${extra}` : '');
                if (previewText) {
                    el.appendChild(makeElement('div', { class: 'game-group-preview' }, previewText));
                }
            }
        }));

        const chevron = makeElement('span', { class: 'game-group-chevron' }, isCollapsed ? '▸' : '▾');
        gameHeader.appendChild(chevron);

        card.appendChild(gameHeader);
        container.appendChild(card);

        if (isCollapsed) return;

        // Sort channels within game: watching first, then online, then by viewers
        group.channels.sort((a, b) => {
            if (a.watching !== b.watching) return b.watching ? 1 : -1;
            if (a.online !== b.online) return b.online ? 1 : -1;
            return (b.viewers || 0) - (a.viewers || 0);
        });

        // Render channels in this game
        group.channels.forEach(channel => {
            const div = document.createElement('div');
            div.className = 'channel-item';
            if (channel.watching) div.classList.add('watching');
            if (channel.online) div.classList.add('online');
            else div.classList.add('offline');

            // Avatar circle (first letter fallback)
            const avatarEl = document.createElement('div');
            avatarEl.className = 'channel-avatar';
            if (channel.logo) {
                const img = document.createElement('img');
                img.src = channel.logo;
                img.alt = channel.name;
                img.onerror = () => { img.style.display = 'none'; avatarEl.textContent = (channel.name || '?')[0].toUpperCase(); };
                avatarEl.appendChild(img);
            } else {
                avatarEl.textContent = (channel.name || '?')[0].toUpperCase();
            }

            const bodyEl = document.createElement('div');
            bodyEl.className = 'channel-body';

            const nameRow = document.createElement('div');
            nameRow.className = 'channel-name-row';
            const nameSpan = makeElement('span', { class: 'channel-name' }, channel.name);
            nameRow.appendChild(nameSpan);
            if (channel.watching) {
                nameRow.appendChild(makeElement('span', { class: 'ch-badge ch-badge--watching' }, '● LIVE'));
            }
            if (channel.drops_enabled) nameRow.appendChild(makeElement('span', { class: 'channel-badge drops' }, 'DROPS'));
            if (channel.acl_based) nameRow.appendChild(makeElement('span', { class: 'channel-badge acl' }, 'ACL'));

            const metaEl = makeElement('div', { class: 'channel-meta' },
                channel.online && channel.viewers !== null
                    ? channel.viewers.toLocaleString() + ' ' + pluralForm(channel.viewers, tr('gui.channels.viewer_singular', 'viewer'), tr('gui.channels.viewers_few', null), tr('gui.channels.viewers', 'viewers'))
                    : tr('gui.channels.offline_short', 'Offline')
            );

            bodyEl.replaceChildren(nameRow, metaEl);

            const children = [avatarEl, bodyEl];
            if (channel.online && channel.viewers !== null) {
                const viewerPill = makeElement('div', { class: 'channel-viewers-pill' },
                    channel.viewers >= 1000
                        ? (channel.viewers / 1000).toFixed(1) + 'K'
                        : String(channel.viewers)
                );
                children.push(viewerPill);
            }
            div.replaceChildren(...children);

            div.onclick = () => selectChannel(channel.id);
            card.appendChild(div);
        });
    });
}

function updateDropProgress(data) {
    // Check if this is a new drop or if remaining seconds changed significantly
    const isNewDrop = !state.currentDrop || state.currentDrop.drop_id !== data.drop_id;

    // Store old remaining seconds before updating state
    const oldRemaining = state.currentDrop ? state.currentDrop.remaining_seconds : null;

    // Update state with new data
    state.currentDrop = data;

    document.getElementById('no-drop-message').style.display = 'none';
    document.getElementById('drop-info').style.display = 'block';
    const qcSkip = document.getElementById('qc-skip-btn');
    if (qcSkip) qcSkip.style.display = '';
    updateQCButtons(document.getElementById('status-text')?.textContent || '');

    document.getElementById('drop-name').textContent = data.drop_name;

    const blacklistBtn = document.getElementById('blacklist-drop-btn');
    if (blacklistBtn) {
        const alreadyBlacklisted = (state.settings.blacklisted_drop_ids || []).includes(data.drop_id);
        blacklistBtn.style.display = data.drop_id ? '' : 'none';
        blacklistBtn.disabled = alreadyBlacklisted;
        blacklistBtn.style.opacity = alreadyBlacklisted ? '0.4' : '';
        blacklistBtn.title = alreadyBlacklisted
            ? tr('gui.progress.already_blacklisted', 'Already blacklisted')
            : tr('gui.progress.blacklist_drop_title', 'Blacklist this drop — exclude it permanently while still mining other drops for this game');
    }

    const thumbEl = document.getElementById('drop-game-thumb');
    if (thumbEl) {
        if (data.game_icon) {
            thumbEl.src = data.game_icon.replace('{width}', '60').replace('{height}', '80');
            thumbEl.alt = data.drop_name || 'Game thumbnail';
            thumbEl.style.display = 'block';
        } else {
            thumbEl.style.display = 'none';
        }
    }

    // Make campaign name clickable — opens drops modal
    const dropGameEl = document.getElementById('drop-game');
    if (data.campaign_id) {
        const link = document.createElement('span');
        link.className = 'drop-campaign-link';
        link.style.cursor = 'pointer';
        link.title = tr('gui.progress.view_campaign_drops', 'View campaign drops');
        link.textContent = data.campaign_name;
        link.addEventListener('click', () => showCampaignDropsModal(data.campaign_id, false));
        dropGameEl.replaceChildren(link, document.createTextNode(` (${data.game_name})`));
    } else {
        dropGameEl.textContent = `${data.campaign_name} (${data.game_name})`;
    }

    const progress = data.progress * 100;
    const fill = document.getElementById('progress-fill');
    fill.style.width = `${progress}%`;
    const pct = document.getElementById('progress-percent');
    if (pct) pct.textContent = `${Math.round(progress)}%`;

    document.getElementById('progress-text').textContent =
        tr('gui.progress.minutes_progress', '{current} / {required} minutes', { current: data.current_minutes, required: data.required_minutes });

    // Drops left + time estimate for this campaign
    const campData = data.campaign_id && state.campaigns
        ? Object.values(state.campaigns).find(c => c.id === data.campaign_id || c.campaign_id === data.campaign_id)
        : null;
    // Campaigns can hold several drops with the same name (Hearthstone: three
    // "Standard Pack"s) -- tell them apart, or blocking one looks like a no-op.
    const sameName = (campData?.drops || []).filter(d => d.name === data.drop_name).length > 1;
    document.getElementById('drop-name').textContent = sameName
        ? `${data.drop_name} (${data.required_minutes} min)`
        : data.drop_name;
    const ignoreBtn = document.getElementById('ignore-campaign-btn');
    if (ignoreBtn) ignoreBtn.style.display = data.campaign_id ? '' : 'none';
    let dropsLeftEl = document.getElementById('progress-drops-left');
    if (!dropsLeftEl) {
        dropsLeftEl = makeElement('div', { id: 'progress-drops-left', class: 'progress-drops-left' });
        document.getElementById('progress-time').insertAdjacentElement('afterend', dropsLeftEl);
    }
    if (campData && campData.drops) {
        // Sub-gated tiers can never be earned by watching, and a drop that already
        // hit 100% locally isn't "left" even if Twitch hasn't confirmed the claim yet —
        // exclude both so this doesn't show as stuck forever.
        const unclaimed = campData.drops.filter(d => !d.is_claimed && (d.required_subs || 0) <= 0
            && (d.current_minutes || 0) < (d.required_minutes || 0) && !isDropBlocked(d));
        // Drops in the same campaign share one watch-minutes clock and progress
        // in parallel (current_minutes ticks up for all of them at once) — the
        // campaign finishes when its slowest drop does, so remaining time is the
        // max across unclaimed drops, not the sum (Bildschirmfoto, Discord, 2026-08-13).
        const remainMins = unclaimed.reduce((m, d) => Math.max(m, (d.required_minutes || 0) - (d.current_minutes || 0)), 0);
        const h = Math.floor(remainMins / 60), m = Math.round(remainMins % 60);
        const timeStr = h > 0 ? `~${h}h ${m}m` : remainMins > 0 ? `~${m}m` : null;
        dropsLeftEl.textContent = unclaimed.length > 0
            ? dropsLeftText(unclaimed.length) + (timeStr ? ' · ' + timeStr : '')
            : tr('gui.campaign_modal.empty_remaining', '✓ All drops claimed');
        dropsLeftEl.style.display = '';
        dropsLeftEl.style.cursor = unclaimed.length > 0 ? 'pointer' : '';
        dropsLeftEl.title = unclaimed.length > 0 ? tr('gui.progress.view_remaining_drops', 'View remaining drops') : '';
        dropsLeftEl.onclick = unclaimed.length > 0
            ? () => showCampaignDropsModal(data.campaign_id, true)
            : null;
    } else {
        dropsLeftEl.style.display = 'none';
    }

    // Only reset the timer if it's a new drop or if backend time differs by more than 2 seconds
    // This prevents constant timer resets from periodic backend updates
    const shouldResetTimer = isNewDrop || oldRemaining === null || Math.abs(oldRemaining - data.remaining_seconds) > 2;

    if (shouldResetTimer) {
        // Cancel any existing countdown timer before starting a new one
        if (state.countdownTimer !== null) {
            clearTimeout(state.countdownTimer);
            state.countdownTimer = null;
        }

        // Start countdown with the new value from backend
        updateRemainingTime(data.remaining_seconds);
    }
    // Otherwise, let the existing timer continue counting down smoothly
}

function updateRemainingTime(seconds) {
    const minutes = Math.floor(seconds / 60);
    const secs = seconds % 60;
    document.getElementById('progress-time').textContent =
        tr('gui.progress.time_remaining', 'Time remaining: {time}', { time: `${minutes}:${secs.toString().padStart(2, '0')}` });

    if (seconds > 0) {
        // Store the timer ID so we can cancel it if needed
        state.countdownTimer = setTimeout(() => updateRemainingTime(seconds - 1), 1000);
    } else {
        state.countdownTimer = null;
    }
}

function clearDropProgress() {
    state.currentDrop = null;

    // Cancel any active countdown timer
    if (state.countdownTimer !== null) {
        clearTimeout(state.countdownTimer);
        state.countdownTimer = null;
    }

    document.getElementById('no-drop-message').style.display = 'block';
    document.getElementById('drop-info').style.display = 'none';
    const qcSkip = document.getElementById('qc-skip-btn');
    if (qcSkip) qcSkip.style.display = 'none';
    updateQCButtons(document.getElementById('status-text')?.textContent || '');
}

// A campaign with nothing left to earn: every drop claimed, sub-gated, or already at 100%.
// Auto-clean removes games whose campaigns are all done; auto-add must use the same rule,
// or the two keep adding and removing the same game on every dashboard visit.
function campaignDone(c) {
    return c.total_drops > 0 && c.drops.every(d =>
        d.is_claimed
        || (d.required_subs || 0) > 0
        // Only trust local minutes when required_minutes is known (>0): "0 >= 0" used to
        // mark whole games done and strip them from the watch list.
        || ((d.required_minutes || 0) > 0 && (d.current_minutes || 0) >= d.required_minutes)
    );
}

function autoAddLinkedGames() {
    if (!state.settings?.auto_add_linked) return;
    const watching = new Set(state.settings.games_to_watch || []);
    // Games the user explicitly removed from the queue while still linked —
    // don't resurrect them on the next poll, or removal is impossible short
    // of unlinking the whole Twitch/Epic account (which drops every game
    // tied to that account, not just the unwanted one).
    const excluded = new Set(state.settings.auto_add_excluded_games || []);
    let changed = false;
    Object.values(state.campaigns).forEach(c => {
        if (c.linked && c.game_name && !watching.has(c.game_name) && !excluded.has(c.game_name) && !campaignDone(c)) {
            watching.add(c.game_name);
            changed = true;
        }
    });
    if (changed) {
        state.settings.games_to_watch = Array.from(watching);
        saveSettings();
        renderGamesToWatch();
        renderChannels();
    }
}

function addCampaign(campaignData) {
    state.campaigns[campaignData.id] = campaignData;
    (campaignData.drops || []).forEach(d => updateLocalDropMinutes(d.id, d.current_minutes || 0));
    renderInventory();
    autoAddLinkedGames();
    if (state.settings?.auto_prioritize) sortGamesByEndDate();
}

function clearInventory() {
    state.campaigns = {};
    renderInventory();
}

function updateDrop(campaignId, dropData) {
    if (state.campaigns[campaignId]) {
        const drops = state.campaigns[campaignId].drops;
        const index = drops.findIndex(d => d.id === dropData.id);
        if (index !== -1) {
            drops[index] = dropData;
            renderInventory();
        }
    }
}

// ==================== Inventory Filtering ====================

function getInventoryFilters() {
    // Get filter state from UI checkboxes and selected games array
    return {
        show_active: document.getElementById('filter-active')?.checked || false,
        show_linked: document.getElementById('filter-linked')?.checked || false,
        show_not_linked: document.getElementById('filter-not-linked')?.checked || false,
        show_upcoming: document.getElementById('filter-upcoming')?.checked || false,
        show_expired: document.getElementById('filter-expired')?.checked || false,
        show_finished: document.getElementById('filter-finished')?.checked || false,
        game_name_search: [...selectedInventoryGames],  // Array of selected game names
        // Benefit type filters (default to true if checkbox doesn't exist)
        show_benefit_item: document.getElementById('filter-benefit-item')?.checked !== false,
        show_benefit_badge: document.getElementById('filter-benefit-badge')?.checked !== false,
        show_benefit_emote: document.getElementById('filter-benefit-emote')?.checked !== false,
        show_benefit_other: document.getElementById('filter-benefit-other')?.checked !== false,
        show_sub_drops: document.getElementById('filter-sub-drops')?.checked || false,
        show_ignored: document.getElementById('filter-ignored')?.checked !== false,
    };
}


function getCampaignStatus(campaign) {
    const now = new Date();
    const startsAt = new Date(campaign.starts_at);
    const endsAt = new Date(campaign.ends_at);
    // Use backend valid flag if present, otherwise derive from timestamps
    const valid = campaign.valid !== undefined ? campaign.valid : (campaign.active || campaign.upcoming);
    const expired = !valid || endsAt <= now;
    const upcoming = valid && now < startsAt;
    const active = valid && !expired && !upcoming;
    return { active, upcoming, expired };
}

function campaignMatchesFilters(campaign, filters) {
    // Calculate "finished" status: all drops claimed
    const isFinished = campaign.total_drops > 0 && campaign.claimed_drops === campaign.total_drops;

    // ignored campaigns and blacklisted games can be hidden
    if (filters.show_ignored === false && !campaignIsMined({ ...campaign, _keepWatch: true })) return false;

    // Always hide finished campaigns unless explicitly shown (fix #52)
    if (!filters.show_finished && isFinished) return false;

    // Link status: only filter when explicitly checked
    if (filters.show_linked && !filters.show_not_linked && !campaign.linked) return false;
    if (filters.show_not_linked && !filters.show_linked && campaign.linked) return false;

    // Check status filters (OR logic among: active, upcoming, expired, finished)
    const hasGameFilter = filters.game_name_search && filters.game_name_search.length > 0;
    const hasStatusFilters = filters.show_active || filters.show_upcoming ||
        filters.show_expired || filters.show_finished || hasGameFilter;

    if (!hasStatusFilters) return true;

    // Compute status live from timestamps to avoid stale backend cache
    const { active, upcoming, expired } = getCampaignStatus(campaign);

    let statusMatch = false;
    if (filters.show_active && active) statusMatch = true;
    if (filters.show_upcoming && upcoming) statusMatch = true;
    if (filters.show_expired && expired) statusMatch = true;
    if (filters.show_finished && isFinished) statusMatch = true;

    if (hasStatusFilters && !hasGameFilter && !statusMatch) return false;

    // Check game name filter (AND logic with status filters, OR logic among selected games)
    if (hasGameFilter) {
        const gameName = campaign.game_name;
        // Campaign must match at least ONE of the selected games
        const gameMatch = filters.game_name_search.includes(gameName);
        if (!gameMatch) {
            return false;
        }
    }

    // Hide subscription-required drops unless show_sub_drops is enabled
    if (!filters.show_sub_drops && campaign.subscription_required) return false;

    // Check benefit type filter - campaign must have at least one drop with a matching benefit type
    // Only filter if at least one benefit type is UNCHECKED (otherwise show all)
    const allBenefitsEnabled = filters.show_benefit_item && filters.show_benefit_badge &&
        filters.show_benefit_emote && filters.show_benefit_other;

    if (!allBenefitsEnabled && campaign.drops) {
        let benefitMatch = false;
        for (const drop of campaign.drops) {
            if (drop.benefits && drop.benefits.length > 0) {
                for (const benefit of drop.benefits) {
                    const benefitType = (benefit.type || '').toUpperCase();
                    // Map filter checkboxes to actual API benefit types
                    if (filters.show_benefit_item && benefitType === 'DIRECT_ENTITLEMENT') benefitMatch = true;
                    if (filters.show_benefit_badge && benefitType === 'BADGE') benefitMatch = true;
                    if (filters.show_benefit_emote && benefitType === 'EMOTE') benefitMatch = true;
                    if (filters.show_benefit_other && benefitType === 'UNKNOWN') benefitMatch = true;
                }
            }
        }
        if (!benefitMatch) {
            return false;
        }
    }


    return true;
}


// Defaults match clearInventoryFilters() / the settings loader (not-linked off, ignored on).
const INVENTORY_FILTER_DEFAULTS = {
    'filter-active': false, 'filter-linked': false, 'filter-not-linked': false, 'filter-expired': false,
    'filter-finished': false, 'filter-sub-drops': false, 'filter-ignored': true,
    'filter-benefit-item': true, 'filter-benefit-badge': true, 'filter-benefit-emote': true, 'filter-benefit-other': true,
};
function updateInventoryFilterCount() {
    const n = Object.entries(INVENTORY_FILTER_DEFAULTS)
        .filter(([id, def]) => { const el = document.getElementById(id); return el && el.checked !== def; }).length;
    const badge = document.getElementById('inventory-filter-count');
    if (badge) { badge.textContent = n; badge.hidden = n === 0; }
}

function initInventoryFilterPopover() {
    const btn = document.getElementById('inventory-filter-btn');
    const pop = document.getElementById('inventory-filter-pop');
    const backdrop = document.getElementById('inventory-filter-backdrop');
    if (!btn || !pop) return;
    const setOpen = (open, refocus) => {
        pop.hidden = !open;
        backdrop.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) pop.querySelector('input, button')?.focus();
        else if (refocus) btn.focus();
    };
    btn.addEventListener('click', () => setOpen(pop.hidden));
    document.getElementById('inventory-filter-close').addEventListener('click', () => setOpen(false, true));
    backdrop.addEventListener('click', () => setOpen(false));
    document.addEventListener('click', e => {
        if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) setOpen(false);
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !pop.hidden) setOpen(false, true);
    });
    pop.addEventListener('change', updateInventoryFilterCount);
    document.getElementById('clear-filters-btn').addEventListener('click', updateInventoryFilterCount);
    updateInventoryFilterCount();
}

function onInventoryFilterChange() {
    // Save filter state to settings and re-render inventory
    saveSettings();
    renderInventory();
}

function clearInventoryFilters() {
    // Uncheck all filter checkboxes
    document.getElementById('filter-active').checked = false;
    if (document.getElementById('filter-linked')) document.getElementById('filter-linked').checked = false;
    document.getElementById('filter-not-linked').checked = false;
    document.getElementById('filter-upcoming').checked = false;
    document.getElementById('filter-expired').checked = false;
    document.getElementById('filter-finished').checked = false;
    document.getElementById('inventory-game-search').value = '';

    // Reset benefit type filters to checked (show all)
    if (document.getElementById('filter-benefit-item')) document.getElementById('filter-benefit-item').checked = true;
    if (document.getElementById('filter-benefit-badge')) document.getElementById('filter-benefit-badge').checked = true;
    if (document.getElementById('filter-benefit-emote')) document.getElementById('filter-benefit-emote').checked = true;
    if (document.getElementById('filter-benefit-other')) document.getElementById('filter-benefit-other').checked = true;

    // Clear selected games
    selectedInventoryGames = [];
    updateGameTagsDisplay();

    // Save and re-render
    saveSettings();
    renderInventory();
}


// ==================== Game Dropdown & Tags ====================

// Track selected games for inventory filter
let selectedInventoryGames = [];
let gameDropdownFocusedIndex = -1;
let gameDropdownVisible = false;

function getAvailableGamesForDropdown() {
    // Combine games from campaigns and availableGames Set
    const gamesFromCampaigns = Object.values(state.campaigns).map(c => c.game_name);
    const gamesFromSettings = Array.from(availableGames || []);

    // Merge and deduplicate
    const allGames = [...new Set([...gamesFromCampaigns, ...gamesFromSettings])];

    // Sort alphabetically
    return allGames.sort((a, b) => a.localeCompare(b));
}

function renderGameDropdown(searchTerm = '') {
    const dropdown = document.getElementById('game-dropdown-list');
    const allGames = getAvailableGamesForDropdown();

    // Filter games by search term (case-insensitive)
    const searchLower = searchTerm.toLowerCase().trim();
    const filteredGames = searchLower
        ? allGames.filter(game => game.toLowerCase().includes(searchLower))
        : allGames;

    dropdown.innerHTML = '';

    if (filteredGames.length === 0) {
        dropdown.replaceChildren(makeElement('div', { class: 'dropdown-item no-results' }, tr('gui.settings.no_games_found', 'No games found')));
        gameDropdownFocusedIndex = -1;
        return;
    }

    filteredGames.forEach((gameName, index) => {
        const isSelected = selectedInventoryGames.includes(gameName);
        const isFocused = index === gameDropdownFocusedIndex;

        const item = document.createElement('div');
        item.className = 'dropdown-item' + (isFocused ? ' focused' : '');
        item.dataset.gameName = gameName;
        item.dataset.index = index;

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = isSelected;
        checkbox.id = `game-dropdown-${index}`;

        const label = document.createElement('label');
        label.setAttribute('for', `game-dropdown-${index}`);
        label.textContent = gameName;

        item.appendChild(checkbox);
        item.appendChild(label);

        // Click handler for the entire item
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleGameSelection(gameName);
        });

        dropdown.appendChild(item);
    });
}

function toggleGameSelection(gameName) {
    const index = selectedInventoryGames.indexOf(gameName);
    if (index >= 0) {
        // Remove game
        selectedInventoryGames.splice(index, 1);
    } else {
        // Add game
        selectedInventoryGames.push(gameName);
    }

    updateGameTagsDisplay();
    renderGameDropdown(document.getElementById('inventory-game-search').value);
    saveSettings();
    renderInventory();
}

function removeGameTag(gameName) {
    const index = selectedInventoryGames.indexOf(gameName);
    if (index >= 0) {
        selectedInventoryGames.splice(index, 1);
        updateGameTagsDisplay();
        renderGameDropdown(document.getElementById('inventory-game-search').value);
        saveSettings();
        renderInventory();
    }
}

function updateGameTagsDisplay() {
    const container = document.getElementById('selected-game-tags');
    container.innerHTML = '';

    selectedInventoryGames.forEach(gameName => {
        const tag = document.createElement('div');
        tag.className = 'game-tag';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'game-tag-name';
        nameSpan.textContent = gameName;

        const removeBtn = document.createElement('button');
        removeBtn.className = 'game-tag-remove';
        removeBtn.textContent = '×';
        removeBtn.setAttribute('aria-label', `Remove ${gameName}`);
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeGameTag(gameName);
        });

        tag.appendChild(nameSpan);
        tag.appendChild(removeBtn);
        container.appendChild(tag);
    });
}

function showGameDropdown() {
    const dropdown = document.getElementById('game-dropdown-list');
    dropdown.style.display = 'block';
    gameDropdownVisible = true;
    gameDropdownFocusedIndex = -1;
    renderGameDropdown(document.getElementById('inventory-game-search').value);
}

function closeGameDropdown() {
    const dropdown = document.getElementById('game-dropdown-list');
    dropdown.style.display = 'none';
    gameDropdownVisible = false;
    gameDropdownFocusedIndex = -1;
}

function handleGameSearchKeydown(event) {
    if (!gameDropdownVisible) {
        return;
    }

    const dropdown = document.getElementById('game-dropdown-list');
    const items = dropdown.querySelectorAll('.dropdown-item:not(.no-results)');
    const maxIndex = items.length - 1;

    if (event.key === 'ArrowDown') {
        event.preventDefault();
        gameDropdownFocusedIndex = Math.min(gameDropdownFocusedIndex + 1, maxIndex);
        renderGameDropdown(document.getElementById('inventory-game-search').value);

        // Scroll focused item into view
        const focusedItem = dropdown.querySelector('.dropdown-item.focused');
        if (focusedItem) {
            focusedItem.scrollIntoView({ block: 'nearest' });
        }
    } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        gameDropdownFocusedIndex = Math.max(gameDropdownFocusedIndex - 1, 0);
        renderGameDropdown(document.getElementById('inventory-game-search').value);

        // Scroll focused item into view
        const focusedItem = dropdown.querySelector('.dropdown-item.focused');
        if (focusedItem) {
            focusedItem.scrollIntoView({ block: 'nearest' });
        }
    } else if (event.key === 'Enter') {
        event.preventDefault();
        if (gameDropdownFocusedIndex >= 0 && gameDropdownFocusedIndex <= maxIndex) {
            const focusedItem = items[gameDropdownFocusedIndex];
            const gameName = focusedItem.dataset.gameName;
            if (gameName) {
                toggleGameSelection(gameName);
            }
        }
    } else if (event.key === 'Escape') {
        event.preventDefault();
        closeGameDropdown();
        document.getElementById('inventory-game-search').blur();
    }
}

function applyInventoryViewMode(listView) {
    document.getElementById('inventory-grid')?.classList.toggle('list-view', listView);
}

function renderManualClaims() {
    const panel = document.getElementById('manual-claim-panel');
    if (!panel) return;
    const cm = state.translations?.gui?.campaign_modal || {};
    const items = [];
    Object.values(state.campaigns).forEach(c => {
        (c.drops || []).forEach(d => {
            if (d.claim_blocked && !d.is_claimed) items.push({ game: c.game_name, drop: d });
        });
    });
    panel.hidden = items.length === 0;
    if (!items.length) return;
    document.getElementById('manual-claim-title').textContent =
        (cm.manual_claim_header || '⚠ Ready to claim manually ({n})').replace('{n}', items.length);
    document.getElementById('manual-claim-hint').textContent =
        cm.manual_claim_hint || "Twitch requires a check this miner can't pass — claim these yourself";
    document.getElementById('manual-claim-btn').textContent = cm.manual_claim_button || 'Open Twitch inventory';
    const list = document.getElementById('manual-claim-list');
    list.replaceChildren();
    items.forEach(({ game, drop }) => {
        const row = document.createElement('div');
        row.className = 'manual-claim-item';
        const benefits = drop.benefits || [];
        const imgUrl = benefits.map(b => b.image_url).find(u => typeof u === 'string' && u.startsWith('https://'));
        if (imgUrl) {
            const img = document.createElement('img');
            img.src = imgUrl;
            img.alt = '';
            img.loading = 'lazy';
            row.appendChild(img);
        }
        const text = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = game || '';
        const sub = document.createElement('span');
        const rewards = benefits.map(b => b.name).filter(Boolean).join(', ');
        sub.textContent = rewards && rewards !== drop.name ? `${drop.name} — ${rewards}` : drop.name;
        text.append(title, sub);
        row.appendChild(text);
        list.appendChild(row);
    });
}

// Inventory order: "ending" = soonest end first, "progress" = closest to done first; mined campaigns before skipped ones
function sortCampaigns(list) {
    const mode = state.settings.inventory_sort || 'default';
    if (mode === 'default') return list;
    const ends = c => Date.parse(c.ends_at || c.endAt || '') || Infinity;
    const left = c => {
        const open = (c.drops || []).filter(d => !d.is_claimed && !(d.required_subs > 0));
        if (!open.length) return Infinity;
        return Math.max(...open.map(d => Math.max(0, (d.required_minutes || 0) - (d.current_minutes || 0))));
    };
    const key = mode === 'ending' ? ends : left;
    return [...list].sort((a, b) => (campaignIsMined(b) - campaignIsMined(a)) || key(a) - key(b));
}

function renderInventory() {
    refreshTitleBadge();
    renderManualClaims();
    const container = document.getElementById('inventory-grid');
    container.innerHTML = '';
    applyInventoryViewMode(state.settings.inventory_list_view || false);

    const t = state.translations;
    const allCampaigns = Object.values(state.campaigns);

    // Apply filters
    const filters = getInventoryFilters();
    const campaigns = sortCampaigns(allCampaigns.filter(campaign => campaignMatchesFilters(campaign, filters)));

    if (allCampaigns.length === 0) {
        const emptyMsg = t.gui?.inventory?.no_campaigns || 'No campaigns loaded yet...';
        container.replaceChildren(makeElement('p', { class: 'empty-message' }, emptyMsg));
        return;
    }

    if (campaigns.length === 0) {
        const filteredMsg = t.gui?.inventory?.no_campaigns_filtered || 'No campaigns match the current filters.';
        container.replaceChildren(makeElement('p', { class: 'empty-message' }, filteredMsg));
        return;
    }
    const inv = t.gui?.inventory || {};

    campaigns.forEach(campaign => {
        const card = document.createElement('div');
        const gameBlacklisted = (state.settings.auto_add_excluded_games || [])
            .some(g => g.toLowerCase() === (campaign.game_name || '').toLowerCase());
        const isIgnored = gameBlacklisted || (state.settings.ignored_campaign_ids || []).includes(campaign.id);
        card.className = `campaign-card${isIgnored ? ' ignored' : ''}`;

        let statusClass = '';
        let statusText = '';
        const liveStatus = getCampaignStatus(campaign);
        if (liveStatus.active) {
            statusClass = 'active';
            statusText = t.gui?.inventory?.status?.active || 'Active';
        } else if (liveStatus.upcoming) {
            statusClass = 'upcoming';
            statusText = t.gui?.inventory?.status?.upcoming || 'Upcoming';
        } else if (liveStatus.expired) {
            statusClass = 'expired';
            statusText = t.gui?.inventory?.status?.expired || 'Expired';
        }

        const claimedCountText = t.gui?.inventory?.claimed_drops || 'claimed';


        // Campaign name link
        const campaignNameLink = makeElement('a', { href: campaign.campaign_url, target: '_blank', rel: 'noopener noreferrer', class: 'campaign-name-link' }, campaign.name, el =>
            el.appendChild(makeElement('span', { class: 'external-link-icon' }, '🔗'))
        );

        // Linked/not linked badge — only show "Link Account" if linking is actually required
        const linkStatusBadge = campaign.link_assumed
            ? makeElement('span', { class: 'campaign-badge linked', title: inv.link_unverified_badge_title || 'Link state unknown - mining because "Mine unverified links" is on' }, inv.link_unverified_badge || 'LINK UNVERIFIED')
            : campaign.linked
            ? makeElement('span', { class: 'campaign-badge linked', title: inv.linked_badge_title || 'Account is linked' }, inv.linked_badge || 'LINKED')
            : campaign.has_badge_or_emote
                ? null  // badge/emote campaigns don't need account linking
                : makeElement('span', { class: 'campaign-badge not-linked', title: inv.link_account_title || 'Click to link your account on Twitch' }, inv.link_account_badge || '🔗 Link Account', el => {
                    el.addEventListener('click', () => window.open(campaign.link_url, '_blank'));
                });

        // Ignored badge — shown for both manually-linked and auto-linked campaigns
        // (i.e. any campaign the user chose to ignore, regardless of link status)
        const ignoredBadge = gameBlacklisted
            ? makeElement('span', { class: 'campaign-badge ignored', title: inv.game_blacklisted_title || 'This game is blacklisted: none of its campaigns are mined, new ones included' }, inv.game_blacklisted_badge || 'GAME BLACKLISTED')
            : isIgnored
            ? makeElement('span', { class: 'campaign-badge ignored', title: inv.ignored_badge_title || 'This campaign is ignored and its drops are not being mined' }, inv.ignored_badge || 'IGNORED')
            : null;

        // Farm toggle button
        const gameName = campaign.game_name;
        const watchList = state.settings.games_to_watch || [];
        const watchListEmpty = watchList.length === 0;
        const inWatchList = !watchListEmpty && watchList.some(g => g.toLowerCase() === gameName.toLowerCase());
        const farmingActive = watchListEmpty || inWatchList;

        const farmToggle = makeElement('button', {
            class: `farm-toggle-btn ${farmingActive ? 'farming' : 'skipped'}`,
            title: watchListEmpty
                ? (inv.farm_title_all || 'All games farming (no filter active)')
                : farmingActive ? (inv.farm_title_skip || 'Click to skip this game') : (inv.farm_title_farm || 'Click to farm this game')
        }, '', el => {
            el.appendChild(makeElement('span', { class: 'farm-state-label' }, farmingActive ? (inv.farming_label || '⛏ Farming') : (inv.skipped_label || '⊘ Skipped')));
            el.appendChild(makeElement('span', { class: 'farm-action-label' }, farmingActive ? (inv.skip_action_label || '⊘ Skip') : (inv.farm_action_label || '⛏ Farm')));
        });

        farmToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            let current = [...(state.settings.games_to_watch || [])];
            const existingIdx = current.findIndex(g => g.toLowerCase() === gameName.toLowerCase());
            if (watchListEmpty) {
                // No filter active — "skip" this game means add all others to the list
                const allGames = [...new Set(Object.values(state.campaigns).map(c => c.game_name))];
                current = allGames.filter(g => g.toLowerCase() !== gameName.toLowerCase());
            } else if (existingIdx >= 0) {
                current.splice(existingIdx, 1);
            } else {
                current.push(gameName);
            }
            state.settings.games_to_watch = current;
            saveSettings();
            renderInventory();
        });

        // Ignore toggle — available on every card (LINKED and auto-linked campaigns
        // alike; there's no separate backend flag for "auto-linked", auto-add-linked
        // just watches games from campaigns where campaign.linked is already true, so
        // gating this on campaign.linked would already cover both, but we don't gate
        // it at all: not-yet-linked campaigns can be pre-emptively ignored too).
        const ignoreToggle = makeElement('button', {
            class: `ignore-toggle-btn ${isIgnored ? 'ignored' : ''}`,
            title: isIgnored
                ? (inv.unignore_title || 'Click to un-ignore this campaign')
                : (inv.ignore_title || 'Click to ignore this campaign — its drops will stop being mined, but the game and its other campaigns keep going')
        }, isIgnored ? (inv.unignore_btn || '↩ Un-ignore') : (inv.ignore_btn || '🚫 Ignore'));

        ignoreToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleIgnoreCampaign(campaign.id);
        });
        if (gameBlacklisted) ignoreToggle.style.display = 'none';

        // Whole game: blacklisted games are never mined, including campaigns that appear later
        const blacklistToggle = makeElement('button', {
            class: `ignore-toggle-btn ${gameBlacklisted ? 'ignored' : ''}`,
            title: gameBlacklisted
                ? (inv.unblacklist_game_title || 'Mine this game again')
                : (inv.blacklist_game_title || 'Never mine this game: all its campaigns, also new ones, are skipped')
        }, gameBlacklisted ? (inv.unblacklist_game_btn || '↩ Unblacklist game') : (inv.blacklist_game_btn || '⛔ Blacklist game'));
        blacklistToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            if (gameBlacklisted) {
                const list = state.settings.auto_add_excluded_games || [];
                state.settings.auto_add_excluded_games = list.filter(g => g.toLowerCase() !== (campaign.game_name || '').toLowerCase());
                saveSettings();
            } else {
                addGameToBlacklist(campaign.game_name);
            }
            renderBlacklistedGames([...(state.settings.auto_add_excluded_games || [])]);
            renderInventory();
        });

        // Link account button
        const campaignGameDiv = makeElement('div', { class: 'campaign-game' }, '', el => {
            if (campaign.game_box_art_url) {
                const iconUrl = campaign.game_box_art_url.replace('{width}', '52').replace('{height}', '70');
                el.appendChild(makeImageElement(iconUrl, campaign.game_name, 'game-icon'));
            }
            el.appendChild(makeElement('span', { class: 'campaign-game-name' }, campaign.game_name));
            if (linkStatusBadge) el.appendChild(linkStatusBadge);
            if (ignoredBadge) el.appendChild(ignoredBadge);
        });

        const campaignHeader = makeElement('div', { class: 'campaign-header' }, '', el => {
            el.appendChild(campaignGameDiv);
            el.appendChild(campaignNameLink);
        });

        // Toggle button
        const dropCount = campaign.drops.filter(d => !filters.show_sub_drops ? (d.required_subs || 0) === 0 : true).length;
        const dropWord = dropWordFor(dropCount);
        const toggleBtn = makeElement('button', { class: 'inv-toggle-btn' }, `▸ ${dropCount} ${dropWord}`);

        // Remaining drops + time estimate — only show for linked campaigns
        const unclaimedDrops = campaign.drops.filter(d => !d.is_claimed
            && (!filters.show_sub_drops ? (d.required_subs || 0) === 0 : true)
            && (d.current_minutes || 0) < (d.required_minutes || 0));
        // Same parallel-clock reasoning as the drop-progress panel above:
        // max across unclaimed drops, not sum.
        const remainingMins = unclaimedDrops.reduce((m, d) => Math.max(m, (d.required_minutes || 0) - (d.current_minutes || 0)), 0);
        const formatTime = mins => {
            if (mins <= 0) return null;
            const h = Math.floor(mins / 60), m = Math.round(mins % 60);
            return h > 0 ? `~${h}h ${m}m` : `~${m}m`;
        };
        const timeEst = formatTime(remainingMins);
        const progressInfo = campaign.linked && !isIgnored && unclaimedDrops.length > 0
            ? makeElement('div', { class: 'campaign-progress-info' }, '', el => {
                el.appendChild(makeElement('span', { class: 'campaign-remaining-drops' }, dropsLeftText(unclaimedDrops.length)));
                if (timeEst) el.appendChild(makeElement('span', { class: 'campaign-time-est' }, timeEst));
            })
            : null;

        const campaignStatus = makeElement('div', { class: 'campaign-status' }, '', el => {
            const infoGroup = makeElement('div', { class: 'campaign-status-info' });
            infoGroup.appendChild(makeElement('span', { class: 'campaign-status-text' }, statusText));
            const subOnlyOpen = (campaign.drops || []).filter(d => !d.is_claimed && d.required_subs > 0).length;
            infoGroup.appendChild(makeElement('span', { class: 'campaign-claimed-count' }, `${campaign.claimed_drops} / ${campaign.total_drops} ${claimedCountText}`));
            if (subOnlyOpen > 0 && !campaign.subscription_required) {
                const allDone = campaign.claimed_drops + subOnlyOpen >= campaign.total_drops;
                infoGroup.appendChild(makeElement('span', {
                    class: `campaign-sub-note${allDone ? ' all-done' : ''}`,
                    title: tr('gui.inventory.sub_only_title', "Needs a channel subscription — can't be earned by watching"),
                }, allDone
                    ? tr('gui.inventory.sub_rest', '✓ all watchable · {n} sub only', { n: subOnlyOpen })
                    : tr('gui.inventory.sub_count', '🔒 {n} sub only', { n: subOnlyOpen })));
            }
            if (campaign.subscription_required) {
                infoGroup.appendChild(makeElement('span', {
                    class: 'campaign-tag-sub',
                    title: tr('gui.inventory.sub_only_title', "Needs a channel subscription — can't be earned by watching"),
                }, tr('gui.inventory.sub_only', '🔒 Sub only')));
            }
            el.appendChild(infoGroup);
            const btnGroup = makeElement('div', { class: 'campaign-status-btns' });
            btnGroup.appendChild(farmToggle);
            btnGroup.appendChild(ignoreToggle);
            if (isIgnored) btnGroup.appendChild(blacklistToggle);  // offered once the campaign is ignored
            btnGroup.appendChild(toggleBtn);
            el.appendChild(btnGroup);
        });

        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            showCampaignDropsModal(campaign.id, false);
        });

        // Wrapped so list-view can lay the whole summary out as one row —
        // drops themselves stay modal-only (showCampaignDropsModal), unlike
        // upstream's inline drop grid, so list-view has no right-hand column.
        const campaignInfo = makeElement('div', { class: 'campaign-info' });
        campaignInfo.append(campaignHeader, campaignStatus);
        if (progressInfo) campaignInfo.appendChild(progressInfo);

        // Campaign timing
        if (liveStatus.active && campaign.ends_at) {
            const endsLabel = t.gui?.inventory?.ends || 'Ends: {time}';
            campaignInfo.appendChild(makeElement('div', { class: 'campaign-timing' }, endsLabel.replace('{time}', new Date(campaign.ends_at).toLocaleString())));
        } else if (liveStatus.upcoming && campaign.starts_at) {
            const startsLabel = t.gui?.inventory?.starts || 'Starts: {time}';
            campaignInfo.appendChild(makeElement('div', { class: 'campaign-timing' }, startsLabel.replace('{time}', new Date(campaign.starts_at).toLocaleString())));
        } else if (liveStatus.expired && campaign.ends_at) {
            const endsLabel = t.gui?.inventory?.ends || 'Ends: {time}';
            campaignInfo.appendChild(makeElement('div', { class: 'campaign-timing' }, endsLabel.replace('{time}', new Date(campaign.ends_at).toLocaleString())));
        }

        card.replaceChildren(campaignInfo);
        container.appendChild(card);
    });
}

function autoCleanWantedQueue() {
    const watchList = state.settings.games_to_watch;
    if (!watchList || watchList.length === 0) return;
    const allCampaigns = Object.values(state.campaigns);
    if (allCampaigns.length === 0) return;

    // Runs silently on every page load/F5 (see the initial_state handler
    // above) — reported on Discord as "game settings reset" for whichever
    // games happen to be fully claimed, since removal here looks identical
    // to a settings bug from the outside. Log what and why so it reads as
    // intentional cleanup instead of a mystery reset.
    const removedGames = [];
    let changed = false;
    const cleaned = watchList.filter(gameName => {
        const gameCampaigns = allCampaigns.filter(c =>
            c.game_name && c.game_name.toLowerCase() === gameName.toLowerCase()
        );
        if (gameCampaigns.length === 0) return true;

        // Only auto-remove when ALL campaigns for this game are effectively done. A
        // literal claimed_drops === total_drops check never fires if any tier is
        // sub-gated (required_subs > 0, e.g. an "UltraViolet"-style reward) — Twitch
        // never lets that claim through without a real subscription, so the game sat
        // in the watch queue forever, endlessly re-picked as an earn target. Mirror
        // DropsCampaign.finished (campaign.py): a drop counts as done if it's claimed,
        // sub-gated, or already hit 100% locally (even if Twitch hasn't confirmed yet).
        const allFullyClaimed = gameCampaigns.every(campaignDone);

        if (allFullyClaimed) { changed = true; removedGames.push(gameName); return false; }
        return true;
    });

    if (changed) {
        state.settings.games_to_watch = cleaned;
        saveSettings();
        renderGamesToWatch();
        addConsoleLine(`Auto-removed from watch list (nothing left to earn — claimed or sub-only): ${removedGames.join(', ')}. Use Preferred Games to keep a game tracked permanently.`);
    }
}

function loginText(key, fallback) {
    return state.translations?.login?.browser_login?.[key] || fallback;
}

function loginHelperBase() {
    return window.location.origin + API_BASE;
}

function showLoginHelperPanel(mode) {
    document.getElementById('login-helper-intro').textContent = mode === 'local'
        ? loginText('helper_intro_local', "Not at this computer? Run this command on the PC you're using instead (needs Python 3 and Google Chrome or Edge):")
        : loginText('helper_intro', "TDM runs on a server, so log in from your own PC: run this command there (needs Python 3 and Google Chrome or Edge). A normal browser window opens -- log in to Twitch and you're done.");
    const base = loginHelperBase();
    const command = `python -c "import urllib.request as u;exec(u.urlopen('${base}/login-helper.py').read())" ${base}`;
    document.getElementById('login-helper-command').textContent = command;
    document.getElementById('login-helper-download').href = `${base}/login-helper.py`;
    const host = window.location.hostname;
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    document.getElementById('login-helper-http-warning').style.display =
        window.location.protocol === 'http:' && !loopback ? 'block' : 'none';
    document.getElementById('login-helper-panel').style.display = 'block';
}

function hideLoginHelperPanel() {
    document.getElementById('login-helper-panel').style.display = 'none';
}

async function copyLoginHelperCommand() {
    const button = document.getElementById('login-helper-copy');
    const code = document.getElementById('login-helper-command');
    let copied = false;
    // navigator.clipboard only exists on https/localhost; a plain-http LAN
    // dashboard falls back to selecting the text and execCommand('copy').
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(code.textContent);
            copied = true;
        } catch (error) {
            console.error('Copy failed:', error);
        }
    }
    if (!copied) {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        try {
            copied = document.execCommand('copy');
        } catch (error) {
            console.error('Copy failed:', error);
        }
    }
    button.textContent = copied
        ? loginText('helper_copied', 'Copied')
        : loginText('helper_copy_manual', 'Selected -- press Ctrl+C');
    setTimeout(() => { button.textContent = loginText('helper_copy', 'Copy'); }, 2500);
}

// Windows tray build: the login window is held back until someone is at the PC. These buttons
// (login panel + System tab) let the user ask for it from the dashboard of THIS miner/account.
function setLoginRequestVisible(visible) {
    document.querySelectorAll('.desktop-login-btn').forEach((btn) => {
        btn.style.display = visible ? '' : 'none';
        btn.disabled = false;
        if (!btn.dataset.bound) {
            btn.dataset.bound = '1';
            btn.addEventListener('click', requestBrowserLogin);
        }
    });
}

async function requestBrowserLogin() {
    document.querySelectorAll('.desktop-login-btn').forEach((btn) => { btn.disabled = true; });
    try {
        const response = await fetch(API_BASE + '/api/login/browser/request', { method: 'POST' });
        const info = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(info.detail || response.statusText);
        setLoginRequestVisible(false);
    } catch (e) {
        setLoginRequestVisible(true);
        console.error('Could not request the Twitch login window:', e);
    }
}

function updateLoginStatus(data) {
    setLoginRequestVisible(Boolean(data.login_pending) && !data.user_id);
    const statusEl = document.getElementById('login-status');
    const loginPanel = document.querySelector('.login-panel');
    const t = state.translations;
    if (data.user_id) {
        const name = data.user_login || String(data.user_id);
        const nameSpan = document.createElement('span');
        nameSpan.style.cssText = 'color:var(--success-color);font-weight:600;';
        nameSpan.textContent = `✓ @${name}`;
        statusEl.replaceChildren(nameSpan);
        statusEl.removeAttribute('translation-key');
        hideLoginHelperPanel();
        if (loginPanel) loginPanel.classList.add('is-logged-in');
    } else {
        const loggedOut = t.login?.status?.logged_out || 'Not logged in';
        statusEl.textContent = data.status || loggedOut;
        statusEl.setAttribute('translation-key', 'logged_out');
        statusEl.style.color = 'var(--text-secondary)';
        if (loginPanel) loginPanel.classList.remove('is-logged-in');
        if (data.login_helper === 'local' || data.login_helper === 'remote') {
            showLoginHelperPanel(data.login_helper);
        } else {
            hideLoginHelperPanel();
        }
    }
}

function updateWantedOrderHint() {
    const hint = document.getElementById('wanted-order-hint');
    if (!hint) return;
    const on = state.settings?.reward_priority_enabled === true;
    hint.textContent = on ? tr('gui.wanted.reward_order_hint', 'Sorted by reward type first (Settings → Mining). Mining list order only breaks ties.') : '';
    hint.style.display = on ? 'block' : 'none';
}

function updateSettingsUI(settings) {
    state.settings = settings;
    renderIntegrity();
    updateWantedOrderHint();
    state.settingsLoaded = true;
    document.getElementById('dark-mode').checked = settings.dark_mode || false;
    const listViewToggle = document.getElementById('inventory-list-view');
    if (listViewToggle) listViewToggle.checked = settings.inventory_list_view || false;
    const unknownLinkToggle = document.getElementById('allow-unknown-link');
    if (unknownLinkToggle) unknownLinkToggle.checked = settings.allow_unknown_link || false;
    const smallToggle = document.getElementById('prefer-small-streamers');
    if (smallToggle) smallToggle.checked = settings.prefer_small_streamers || false;
    applyInventoryViewMode(settings.inventory_list_view || false);
    document.getElementById('connection-quality').value = settings.connection_quality || 1;
    document.getElementById('minimum-refresh-interval').value = settings.minimum_refresh_interval_minutes || 30;

    // Update proxy settings and indicator
    const proxyUrl = settings.proxy || '';
    const proxyInput = document.getElementById('proxy-url');
    if (proxyInput) proxyInput.value = proxyUrl;

    const proxyIndicator = document.getElementById('proxy-indicator');
    if (proxyIndicator) {
        proxyIndicator.style.display = proxyUrl ? 'inline-flex' : 'none';
        proxyIndicator.title = proxyUrl ? `Proxy active: ${proxyUrl}` : 'Proxy disabled';
    }

    // Update language dropdown if we have the current language
    if (settings.language) {
        const languageSelect = document.getElementById('language');
        if (languageSelect) {
            languageSelect.value = settings.language;
        }
    }

    if (settings.dark_mode) {
        document.body.classList.add('dark-mode');
    } else {
        document.body.classList.remove('dark-mode');
    }

    // Update available games if provided in settings
    if (settings.games_available) {
        availableGames = new Set(settings.games_available);
    }

    const autoPrioritizeToggle = document.getElementById('auto-prioritize-toggle');
    if (autoPrioritizeToggle) autoPrioritizeToggle.checked = !!settings.auto_prioritize;
    const autoAddLinkedToggle = document.getElementById('auto-add-linked-toggle');
    if (autoAddLinkedToggle) autoAddLinkedToggle.checked = !!settings.auto_add_linked;
    const tabCounterToggle = document.getElementById('tab-counter-toggle');
    if (tabCounterToggle) tabCounterToggle.checked = settings.tab_counter_enabled !== false;

    // Restore inventory filters from settings
    if (settings.inventory_filters) {
        document.getElementById('filter-active').checked = settings.inventory_filters.show_active || false;
        const filterLinked = document.getElementById('filter-linked');
        if (filterLinked) filterLinked.checked = settings.inventory_filters.show_linked || false;
        document.getElementById('filter-not-linked').checked = settings.inventory_filters.show_not_linked || false;
        document.getElementById('filter-upcoming').checked = settings.inventory_filters.show_upcoming || false;
        document.getElementById('filter-expired').checked = settings.inventory_filters.show_expired || false;
        document.getElementById('filter-finished').checked = settings.inventory_filters.show_finished || false;

        // Restore selected games array
        selectedInventoryGames = Array.isArray(settings.inventory_filters.game_name_search)
            ? [...settings.inventory_filters.game_name_search]
            : [];  // Handle old string format gracefully
        updateGameTagsDisplay();

        // Restore benefit type filters (default to true if not set)
        if (document.getElementById('filter-benefit-item')) document.getElementById('filter-benefit-item').checked = settings.inventory_filters.show_benefit_item !== false;
        if (document.getElementById('filter-benefit-badge')) document.getElementById('filter-benefit-badge').checked = settings.inventory_filters.show_benefit_badge !== false;
        if (document.getElementById('filter-benefit-emote')) document.getElementById('filter-benefit-emote').checked = settings.inventory_filters.show_benefit_emote !== false;
        if (document.getElementById('filter-benefit-other')) document.getElementById('filter-benefit-other').checked = settings.inventory_filters.show_benefit_other !== false;
        if (document.getElementById('filter-sub-drops')) document.getElementById('filter-sub-drops').checked = settings.inventory_filters.show_sub_drops || false;
        if (document.getElementById('filter-ignored')) document.getElementById('filter-ignored').checked = settings.inventory_filters.show_ignored !== false;
        updateInventoryFilterCount();
    }

    // Restore mining benefit filters
    if (settings.mining_benefits) {
        if (document.getElementById('mining-benefit-item')) document.getElementById('mining-benefit-item').checked = settings.mining_benefits.DIRECT_ENTITLEMENT;
        if (document.getElementById('mining-benefit-badge')) document.getElementById('mining-benefit-badge').checked = settings.mining_benefits.BADGE;
        if (document.getElementById('mining-benefit-emote')) document.getElementById('mining-benefit-emote').checked = settings.mining_benefits.EMOTE;
        if (document.getElementById('mining-benefit-unknown')) document.getElementById('mining-benefit-unknown').checked = settings.mining_benefits.UNKNOWN;
    }


    // Reward type priority
    const rewardEnabledEl = document.getElementById('reward-priority-enabled');
    if (rewardEnabledEl) rewardEnabledEl.checked = settings.reward_priority_enabled === true;
    renderRewardPriority();

    // Update games to watch lists
    renderGamesToWatch();

    // Re-render channels list to apply filter based on updated games to watch
    renderChannels();

    // Restore discord webhook fields
    const webhookDropsEl = document.getElementById('discord-webhook-drops');
    if (webhookDropsEl) webhookDropsEl.value = settings.discord_webhook_drops || '';
    const webhookPointsEl = document.getElementById('discord-webhook-points');
    if (webhookPointsEl) webhookPointsEl.value = settings.discord_webhook_points || '';
    const webhookHealthEl = document.getElementById('discord-webhook-health');
    if (webhookHealthEl) webhookHealthEl.value = settings.discord_webhook_health || '';
    const blacklistEl = document.getElementById('drop-blacklist-input');
    if (blacklistEl) blacklistEl.value = (settings.drop_name_blacklist || []).join(', ');
    renderBlacklistedDropIds(settings.blacklisted_drop_ids || []);
    renderBlacklistedGames(settings.auto_add_excluded_games || []);

    const claimCpEl = document.getElementById('claim-channel-points');
    if (claimCpEl) claimCpEl.checked = settings.claim_channel_points !== false;

    renderIdleChannels(settings.idle_channels || []);

    const idleFollowedEl = document.getElementById('idle-use-followed');
    if (idleFollowedEl) idleFollowedEl.checked = settings.idle_use_followed === true;

    const idleParallelEl = document.getElementById('idle-parallel');
    if (idleParallelEl) idleParallelEl.checked = settings.idle_parallel !== false;

    const priorityListOnlyEl = document.getElementById('priority-list-only');
    if (priorityListOnlyEl) priorityListOnlyEl.checked = settings.priority_list_only !== false;

    renderPreferredGames(settings.preferred_games || []);
    renderPreferredWaiting();
    renderDailyWatch(settings.daily_watch_games || []);
    const dailyMinutesEl = document.getElementById('daily-watch-minutes');
    if (dailyMinutesEl) dailyMinutesEl.value = settings.daily_watch_minutes || 60;
    refreshDailyWatchStatus();

    const schedulerEnabled = document.getElementById('scheduler-enabled');
    if (schedulerEnabled) schedulerEnabled.checked = settings.scheduler_enabled || false;
    const schedulerStart = document.getElementById('scheduler-start');
    if (schedulerStart) schedulerStart.value = settings.scheduler_start || '22:00';
    const schedulerStop = document.getElementById('scheduler-stop');
    if (schedulerStop) schedulerStop.value = settings.scheduler_stop || '08:00';

    // Predictions settings
    const makePred = document.getElementById('set-make-predictions');
    if (makePred) makePred.checked = settings.make_predictions || false;
    const betStrategy = document.getElementById('set-bet-strategy');
    if (betStrategy) betStrategy.value = settings.bet_strategy || 'SMART';
    const betGap = document.getElementById('set-bet-gap');
    if (betGap) betGap.value = settings.bet_percentage_gap ?? 20;
    const betPct = document.getElementById('set-bet-pct');
    if (betPct) betPct.value = settings.bet_percentage ?? 5;
    const betMax = document.getElementById('set-bet-max');
    if (betMax) betMax.value = settings.bet_max_points ?? 50000;
    const betMin = document.getElementById('set-bet-min');
    if (betMin) betMin.value = settings.bet_minimum_points ?? 1000;
    const betDelay = document.getElementById('set-bet-delay');
    if (betDelay) betDelay.value = settings.bet_delay_seconds ?? 30;
    renderPredChannels(settings.prediction_channels || []);
    loadChannelOverrides(settings.channel_strategies || {});

    // Re-render inventory to apply filters
    renderInventory();

    // Update Discord bot pairing status (fetch live since WebSocket data lacks bot_paired)
    fetch(API_BASE + '/api/pair/status').then(r => r.json()).then(d => updateBotPairedUI(d.paired)).catch(() => updateBotPairedUI(settings.bot_paired || false));
    botLinkPoll();
}

function updateBotPairedUI(paired) {
    const badge = document.getElementById('bot-status-badge');
    const revokeBtn = document.getElementById('bot-revoke-btn');
    if (badge && !botLinkConnected) {
        badge.replaceChildren();
        const span = document.createElement('span');
        span.style.color = paired ? '#1DA980' : '#8991A6';
        const db = state.translations.gui?.settings?.discord_bot;
        span.textContent = paired ? (db?.connected || '✅ Connected') : (db?.not_connected || 'Not connected');
        badge.appendChild(span);
    }
    if (revokeBtn) revokeBtn.style.display = paired ? 'inline-block' : 'none';
    const configBox = document.getElementById('bot-channel-config');
    if (configBox) {
        if (paired) {
            configBox.style.display = 'block';
            loadBotChannelConfig();
        } else {
            configBox.style.display = 'none';
        }
    }
}

async function loadBotChannelConfig() {
    try {
        const res = await fetch(API_BASE + '/api/discord-bot/config');
        if (!res.ok) return;
        const data = await res.json();
        const channels = data.channels || {};
        const dropsEl = document.getElementById('bot-drops-channel');
        const pointsEl = document.getElementById('bot-points-channel');
        const dropsClear = document.getElementById('bot-drops-clear-btn');
        const pointsClear = document.getElementById('bot-points-clear-btn');
        const fmtChannels = arr => arr && arr.length ? arr.map(c => `#${c.name || c.id}`).join(', ') : null;
        const dropsStr = fmtChannels(channels.drops);
        const pointsStr = fmtChannels(channels.points);
        if (dropsEl) dropsEl.textContent = dropsStr || '—';
        if (pointsEl) pointsEl.textContent = pointsStr || '—';
        if (dropsClear) dropsClear.style.display = dropsStr ? 'inline-block' : 'none';
        if (pointsClear) pointsClear.style.display = pointsStr ? 'inline-block' : 'none';
        const healthStr = fmtChannels(channels.health);
        const healthEl = document.getElementById('bot-health-channel');
        const healthClear = document.getElementById('bot-health-clear-btn');
        if (healthEl) healthEl.textContent = healthStr || '—';
        if (healthClear) healthClear.style.display = healthStr ? 'inline-block' : 'none';
    } catch (e) {}
}

async function botClearChannel(type) {
    if (!confirm(tr('gui.settings.discord_bot.clear_confirm', 'Clear the {type} notification channel?', { type }))) return;
    try {
        const res = await fetch(API_BASE + `/api/discord-bot/config/channel/${type}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(await res.text());
        loadBotChannelConfig();
    } catch (e) {
        alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
    }
}

async function botGenerateCode() {
    const box = document.getElementById('bot-pair-code-box');
    const codeText = document.getElementById('bot-pair-code-text');
    const btn = document.getElementById('bot-generate-btn');
    if (btn) { btn.disabled = true; btn.textContent = state.translations.gui?.settings?.discord_bot?.generating || 'Generating...'; }
    try {
        const res = await fetch(API_BASE + '/api/pair/generate', { method: 'POST' });
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        const serverUrl = window.location.origin;
        if (codeText) {
            codeText.replaceChildren();
            const urlLine = document.createElement('div');
            urlLine.append('URL: ');
            const urlB = document.createElement('b');
            urlB.textContent = serverUrl;
            urlLine.appendChild(urlB);
            const codeLine = document.createElement('div');
            codeLine.append('Code: ');
            const codeB = document.createElement('b');
            codeB.textContent = data.code;
            codeLine.appendChild(codeB);
            codeText.append(urlLine, codeLine);
        }
        if (box) box.style.display = 'block';
    } catch (e) {
        alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = state.translations.gui?.settings?.discord_bot?.generate_code || 'Generate code'; }
    }
}

let botLinkTimer = null;
let botLinkCode = '';
let botLinkConnected = false;

function botLinkSetState(st) {
    const connected = !!(st && st.linked);
    botLinkConnected = connected;
    const box = document.getElementById('bot-link-box');
    const connectBtn = document.getElementById('bot-connect-btn');
    const discBtn = document.getElementById('bot-link-disconnect-btn');
    if (connectBtn) connectBtn.style.display = connected ? 'none' : '';
    if (discBtn) discBtn.style.display = connected ? 'inline-block' : 'none';
    if (connected) {
        if (box) box.style.display = 'none';
        clearInterval(botLinkTimer);
        botLinkTimer = null;
    }
    const badge = document.getElementById('bot-status-badge');
    if (badge && connected) {
        badge.replaceChildren();
        const span = document.createElement('span');
        span.style.color = '#1DA980';
        span.textContent = tr('gui.settings.discord_bot.link_connected', 'Connected to Discord ✓');
        badge.appendChild(span);
    }
    return connected;
}

async function botLinkPoll() {
    try {
        const res = await fetch(API_BASE + '/api/bot-link/status');
        if (!res.ok) return;
        const st = await res.json();
        if (!st.connected && botLinkTimer) {
            // relay forgot us (unlinked in Discord or code expired): stop polling
            clearInterval(botLinkTimer);
            botLinkTimer = null;
            const box = document.getElementById('bot-link-box');
            if (box) box.style.display = 'none';
        }
        botLinkSetState(st);
    } catch (e) {}
}

async function botLinkStart() {
    const btn = document.getElementById('bot-connect-btn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(API_BASE + '/api/bot-link/start', { method: 'POST' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
        const data = await res.json();
        botLinkCode = data.code;
        document.getElementById('bot-link-code').textContent = data.code;
        document.getElementById('bot-link-cmd').textContent = '/link code:' + data.code;
        document.getElementById('bot-link-box').style.display = 'block';
        clearInterval(botLinkTimer);
        botLinkTimer = setInterval(botLinkPoll, 3000);
    } catch (e) {
        alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
    } finally {
        if (btn) btn.disabled = false;
    }
}

function botLinkCopy() {
    const cmd = '/link code:' + botLinkCode;
    const btn = document.getElementById('bot-link-copy-btn');
    const done = () => {
        if (!btn) return;
        const old = btn.textContent;
        btn.textContent = tr('gui.settings.discord_bot.copied', 'Copied');
        setTimeout(() => { btn.textContent = old; }, 1500);
    };
    if (navigator.clipboard) navigator.clipboard.writeText(cmd).then(done).catch(() => {});
}

async function botLinkDisconnect() {
    if (!confirm(state.translations.gui?.settings?.discord_bot?.disconnect_confirm || 'Disconnect the Discord bot?')) return;
    try {
        const res = await fetch(API_BASE + '/api/bot-link', { method: 'DELETE' });
        if (!res.ok) throw new Error(await res.text());
        botLinkSetState({ linked: false });
        const badge = document.getElementById('bot-status-badge');
        if (badge) badge.replaceChildren();
        fetch(API_BASE + '/api/pair/status').then(r => r.json()).then(d => updateBotPairedUI(d.paired)).catch(() => {});
    } catch (e) {
        alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
    }
}

async function botRevoke() {
    if (!confirm(state.translations.gui?.settings?.discord_bot?.disconnect_confirm || 'Disconnect the Discord bot?')) return;
    try {
        const res = await fetch(API_BASE + '/api/pair/revoke', { method: 'DELETE' });
        if (!res.ok) throw new Error(await res.text());
        updateBotPairedUI(false);
        const box = document.getElementById('bot-pair-code-box');
        if (box) box.style.display = 'none';
    } catch (e) {
        alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
    }
}

function updateManualModeUI(manualModeInfo) {
    // Bug: clicking a channel enters manual mode server-side with no way
    // to cancel — this stub used to swallow the event entirely, leaving
    // no badge and no cancel affordance in the DOM at all
    // (QFTFHT, Discord, 2026-08-13).
    const manualBadge = document.getElementById('manual-mode-badge');
    const autoBadge = document.getElementById('auto-mode-badge');
    const manualGameName = document.getElementById('manual-game-name');
    if (!manualBadge || !autoBadge) return;

    if (manualModeInfo.active) {
        manualBadge.classList.remove('hidden');
        autoBadge.classList.add('hidden');
        if (manualGameName) manualGameName.textContent = manualModeInfo.game_name || '';
    } else {
        manualBadge.classList.add('hidden');
        autoBadge.classList.remove('hidden');
    }
}

// ==================== Games to Watch Management ====================

let availableGames = new Set(); // All games from campaigns
let draggedElement = null;

socket.on('games_available', (data) => {
    availableGames = new Set(data.games || []);
    renderGamesToWatch();
});

// Per-campaign ignore (Inventory grid) — distinct from the per-game
// "Blacklisted Games" list (auto_add_excluded_games) and the per-drop
// blacklist (blacklisted_drop_ids): this stops mining for one specific
// campaign only, leaving the game and its other campaigns untouched.
function toggleIgnoreCampaign(campaignId) {
    const ids = state.settings.ignored_campaign_ids || [];
    const idx = ids.indexOf(campaignId);
    if (idx >= 0) {
        ids.splice(idx, 1);
    } else {
        ids.push(campaignId);
    }
    state.settings.ignored_campaign_ids = ids;
    saveSettingsPatch({ ignored_campaign_ids: ids });
    renderInventory();
}

function renderBlacklistedDropIds(ids) {
    state.settings.blacklisted_drop_ids = ids;
    const container = document.getElementById('blacklisted-drop-ids-list');
    if (!container) return;
    container.replaceChildren();
    ids.forEach((id, idx) => {
        const item = document.createElement('div');
        item.className = 'sortable-item';
        const label = document.createElement('span');
        label.textContent = id;
        const btn = document.createElement('button');
        btn.className = 'remove-btn';
        btn.textContent = '✕';
        btn.addEventListener('click', () => {
            state.settings.blacklisted_drop_ids.splice(idx, 1);
            renderBlacklistedDropIds([...state.settings.blacklisted_drop_ids]);
            saveSettingsPatch({ blacklisted_drop_ids: state.settings.blacklisted_drop_ids });
        });
        item.appendChild(label);
        item.appendChild(btn);
        container.appendChild(item);
    });
}

function renderBlacklistedGames(games) {
    state.settings.auto_add_excluded_games = games;
    const container = document.getElementById('blacklisted-games-list');
    if (!container) return;
    container.replaceChildren();
    games.slice().sort((a, b) => a.localeCompare(b)).forEach(name => {
        const item = document.createElement('div');
        item.className = 'sortable-item';
        const label = document.createElement('span');
        label.textContent = name;
        const btn = document.createElement('button');
        btn.className = 'remove-btn';
        btn.textContent = '✕';
        btn.addEventListener('click', () => {
            setAutoAddExcluded(name, false);
            renderBlacklistedGames([...state.settings.auto_add_excluded_games]);
            saveSettings();
        });
        item.appendChild(label);
        item.appendChild(btn);
        container.appendChild(item);
    });
}

// Blacklist a game directly (Settings → Blacklisted Games), without requiring
// it to have been added to Games to Watch and removed first. If it's currently
// watched, removeGameFromWatch() already excludes+saves+re-renders both lists.
function addGameToBlacklist(gameName) {
    const name = (gameName || '').trim();
    if (!name) return;
    const excluded = state.settings.auto_add_excluded_games || [];
    if (excluded.map(g => g.toLowerCase()).includes(name.toLowerCase())) return;
    const watching = state.settings.games_to_watch || [];
    if (watching.includes(name)) {
        removeGameFromWatch(name);
        renderBlacklistedGames([...state.settings.auto_add_excluded_games]);
        return;
    }
    setAutoAddExcluded(name, true);
    renderBlacklistedGames([...state.settings.auto_add_excluded_games]);
    saveSettings();
}

function isDropBlocked(drop) {
    const name = (drop.name || '').toLowerCase();
    return (state.settings.blacklisted_drop_ids || []).includes(drop.id)
        || (state.settings.drop_name_blacklist || []).some(kw => kw.trim() && name.includes(kw.trim().toLowerCase()));
}

function ignoreCurrentCampaign() {
    const drop = state.currentDrop;
    if (!drop || !drop.campaign_id) return;
    if ((state.settings.ignored_campaign_ids || []).includes(drop.campaign_id)) return;
    if (!confirm(tr('gui.progress.ignore_campaign_confirm', 'Ignore the campaign "{campaign}"? None of its drops will be mined or claimed anymore.', { campaign: drop.campaign_name }))) return;
    toggleIgnoreCampaign(drop.campaign_id);
}

function blacklistCurrentDrop() {
    const drop = state.currentDrop;
    if (!drop || !drop.drop_id) return;
    const ids = state.settings.blacklisted_drop_ids || [];
    if (ids.includes(drop.drop_id)) return;
    if (!confirm(tr('gui.progress.blacklist_confirm', 'Permanently blacklist "{drop}"? It will be excluded from mining from now on, but other drops for this game will keep being mined.', { drop: drop.drop_name }))) return;
    renderBlacklistedDropIds([...ids, drop.drop_id]);
    saveSettingsPatch({ blacklisted_drop_ids: state.settings.blacklisted_drop_ids });
    const btn = document.getElementById('blacklist-drop-btn');
    if (btn) {
        btn.disabled = true;
        btn.style.opacity = '0.4';
        btn.title = tr('gui.progress.already_blacklisted', 'Already blacklisted');
    }
}

function renderIdleChannels(channels) {
    state.settings.idle_channels = channels;
    const container = document.getElementById('idle-channels-list');
    if (!container) return;
    container.replaceChildren();
    // The list is in priority order (the first live channel is watched):
    // reorder it by dragging, like the Preferred Games list.
    channels.forEach((ch, idx) => {
        const item = document.createElement('div');
        item.className = 'sortable-item';
        item.draggable = true;
        item.dataset.channel = ch;
        const label = document.createElement('span');
        label.textContent = ch;
        const btn = document.createElement('button');
        btn.className = 'remove-btn';
        btn.textContent = '✕';
        btn.addEventListener('click', () => {
            state.settings.idle_channels.splice(idx, 1);
            renderIdleChannels([...state.settings.idle_channels]);
            saveSettings();
        });
        item.appendChild(label);
        item.appendChild(btn);
        container.appendChild(item);
        item.addEventListener('dragstart', handleDragStart);
        item.addEventListener('dragover', handleDragOver);
        item.addEventListener('drop', handleDrop);
        item.addEventListener('dragend', handleIdleChannelsDragEnd);
    });
}

function handleIdleChannelsDragEnd(e) {
    e.target.classList.remove('dragging');
    const container = document.getElementById('idle-channels-list');
    const newOrder = Array.from(container.querySelectorAll('.sortable-item')).map(item => item.dataset.channel);
    renderIdleChannels(newOrder);
    saveSettings();
}

function renderPreferredGames(games) {
    state.settings.preferred_games = games;
    const container = document.getElementById('preferred-games-list');
    if (!container) return;
    container.replaceChildren();
    games.forEach((g, idx) => {
        const item = document.createElement('div');
        item.className = 'sortable-item';
        item.draggable = true;
        item.dataset.game = g;
        const label = document.createElement('span');
        label.textContent = g;
        const btn = document.createElement('button');
        btn.className = 'remove-btn';
        btn.textContent = '✕';
        btn.addEventListener('click', () => {
            state.settings.preferred_games.splice(idx, 1);
            renderPreferredGames([...state.settings.preferred_games]);
            saveSettings();
        });
        item.appendChild(label);
        item.appendChild(btn);
        container.appendChild(item);
        item.addEventListener('dragstart', handleDragStart);
        item.addEventListener('dragover', handleDragOver);
        item.addEventListener('drop', handleDrop);
        item.addEventListener('dragend', handlePreferredGamesDragEnd);
    });
}

function handlePreferredGamesDragEnd(e) {
    e.target.classList.remove('dragging');
    const container = document.getElementById('preferred-games-list');
    const items = container.querySelectorAll('.sortable-item');
    const newOrder = Array.from(items).map(item => item.dataset.game);
    state.settings.preferred_games = newOrder;
    renderPreferredGames(newOrder);
    saveSettings();
}

function renderDailyWatch(games) {
    state.settings.daily_watch_games = games;
    const container = document.getElementById('daily-watch-list');
    if (!container) return;
    const progress = new Map((state.dailyWatchStatus || []).map(e => [e.game.toLowerCase(), e]));
    container.replaceChildren();
    games.forEach((g, idx) => {
        const st = progress.get(g.toLowerCase());
        const item = document.createElement('div');
        item.className = 'daily-watch-item';
        const info = document.createElement('div');
        info.className = 'daily-watch-info';
        const name = document.createElement('span');
        name.className = 'daily-watch-name';
        name.textContent = g;
        info.appendChild(name);
        if (st) {
            const detail = document.createElement('span');
            detail.className = 'daily-watch-detail';
            let text = tr('gui.settings.daily_watch_progress', '{minutes} / {quota} min today', { minutes: st.minutes, quota: st.quota });
            if (st.minutes >= st.quota) text += ' · ' + tr('gui.settings.daily_watch_done', 'done for today');
            else if (st.channel) text += ' · ' + st.channel;
            detail.textContent = text;
            info.appendChild(detail);
        }
        const btn = document.createElement('button');
        btn.className = 'remove-btn';
        btn.textContent = '✕';
        btn.addEventListener('click', () => {
            state.settings.daily_watch_games.splice(idx, 1);
            renderDailyWatch([...state.settings.daily_watch_games]);
            saveSettings();
        });
        item.appendChild(info);
        item.appendChild(btn);
        container.appendChild(item);
    });
}

async function refreshDailyWatchStatus() {
    const panel = document.getElementById('settings-panel-games');
    if (!panel || panel.hidden || document.hidden || !(state.settings.daily_watch_games || []).length) return;
    try {
        const r = await fetch(API_BASE + '/api/daily-watch/status');
        if (!r.ok) return;
        state.dailyWatchStatus = (await r.json()).games || [];
        renderDailyWatch([...(state.settings.daily_watch_games || [])]);
    } catch (e) { /* status is cosmetic */ }
}
setInterval(refreshDailyWatchStatus, 15000);

function renderGamesToWatch() {
    const selectedGames = state.settings.games_to_watch || [];
    const filterText = document.getElementById('games-filter')?.value.toLowerCase() || '';

    // Render selected games (sortable)
    renderSelectedGames(selectedGames);

    // Render available games (checkboxes for unselected games)
    // Games whose campaigns are all done are left out: auto-clean would remove them from the
    // queue again on the next visit, which looked like the selection not being saved.
    const doneGames = new Set(Array.from(availableGames).filter(game => {
        const camps = Object.values(state.campaigns).filter(c => c.game_name?.toLowerCase() === game.toLowerCase());
        return camps.length > 0 && camps.every(campaignDone);
    }));
    const unselectedGames = Array.from(availableGames)
        .filter(game => !selectedGames.includes(game) && !doneGames.has(game))
        .filter(game => game.toLowerCase().includes(filterText))
        .sort();

    renderAvailableGames(unselectedGames, filterText);
    renderPreferredWaiting();
    renderBlacklistedGames(state.settings.auto_add_excluded_games || []);
}

function renderPreferredWaiting() {
    const panel = document.getElementById('preferred-waiting-panel');
    const list = document.getElementById('preferred-waiting-list');
    if (!panel || !list) return;
    const preferred = state.settings.preferred_games || [];
    const inQueue = new Set((state.settings.games_to_watch || []).map(g => g.toLowerCase()));
    const waiting = preferred.filter(g => !inQueue.has(g.toLowerCase()));
    if (!waiting.length) { panel.style.display = 'none'; return; }
    panel.style.display = '';
    list.replaceChildren();
    waiting.forEach(g => {
        const item = document.createElement('div');
        item.className = 'wq-waiting-item';
        const name = document.createElement('span');
        name.className = 'wq-waiting-name';
        name.textContent = g;
        const badge = document.createElement('span');
        badge.className = 'wq-waiting-badge';
        badge.textContent = tr('gui.wanted.no_campaign', 'No campaign');
        item.append(name, badge);
        list.appendChild(item);
    });
}

function renderSelectedGames(games) {
    const container = document.getElementById('selected-games-list');
    if (!container) return;

    const t = state.translations;
    container.innerHTML = '';
    const linkedGames = new Set();
    const unverifiedGames = new Set();
    Object.values(state.campaigns).forEach(c => {
        const name = c.game_name?.toLowerCase();
        if (c.linked && !c.link_assumed) linkedGames.add(name);
        else if (c.link_unknown) unverifiedGames.add(name);
    });

    if (games.length === 0) {
        const emptyMsg = t.gui?.settings?.no_games_selected || 'No games selected. Check games below to add them.';
        container.replaceChildren(makeElement('p', { class: 'empty-message' }, emptyMsg));
        return;
    }

    games.forEach((game, index) => {
        const div = document.createElement('div');
        div.className = 'sortable-item';
        div.draggable = true;
        div.dataset.game = game;
        const priorityInput = makeElement('input', {
            type: 'number',
            class: 'priority-input',
            value: String(index + 1),
            min: '1',
            max: String(games.length),
        });
        div.replaceChildren(
            makeElement('span', { class: 'drag-handle' }, '☰'),
            priorityInput,
            makeElement('span', { class: 'game-name' }, game),
            ...(state.settings.allow_unknown_link && unverifiedGames.has(game.toLowerCase()) && !linkedGames.has(game.toLowerCase())
                ? [makeElement('span', {
                    class: 'campaign-badge unverified',
                    title: tr('gui.inventory.link_unverified_badge_title', 'Link state unknown - mining because "Mine unverified links" is on'),
                }, tr('gui.inventory.link_unverified_badge', 'LINK UNVERIFIED'))]
                : []),
            makeElement('button', { class: 'remove-btn' }, '✕'),
        );

        // Editable priority number -- ported from upstream #94: lets a user
        // jump a game straight to a position instead of only drag-reordering
        // one slot at a time. Writes to the same games_to_watch order our
        // existing drag-and-drop already reads/writes, so the two don't fight.
        priorityInput.addEventListener('change', (e) => {
            const priority = Number(e.target.value);
            if (e.target.value.trim() && Number.isInteger(priority)) {
                changeGamePriority(game, priority - 1);
            } else {
                e.target.value = String(index + 1); // Reset on invalid
            }
        });

        // Event listener for the delete button
        const removeBtn = div.querySelector('.remove-btn');
        removeBtn.addEventListener('click', () => removeGameFromWatch(game));

        // Drag event handlers
        div.addEventListener('dragstart', handleDragStart);
        div.addEventListener('dragover', handleDragOver);
        div.addEventListener('drop', handleDrop);
        div.addEventListener('dragend', handleDragEnd);

        container.appendChild(div);
    });
}

function renderAvailableGames(games, filterText) {
    const container = document.getElementById('available-games-list');
    if (!container) return;

    const t = state.translations;
    container.innerHTML = '';

    if (games.length === 0) {
        if (filterText) {
            const emptyMsg = t.gui?.settings?.no_games_match || 'No games match your search.';
            const addHint = t.gui?.settings?.add_game_hint || ' Click "Add Game" to add it manually.';
            container.replaceChildren(makeElement('p', { class: 'empty-message' }, `${emptyMsg}${addHint}`));
        } else {
            const emptyMsg = t.gui?.settings?.all_games_selected || 'All games are selected or no games available.';
            container.replaceChildren(makeElement('p', { class: 'empty-message' }, emptyMsg));
        }
        return;
    }

    games.forEach(game => {
        const label = document.createElement('label');
        label.className = 'game-checkbox';
        label.replaceChildren(
            makeElement('input', { type: 'checkbox', value: game }),
            makeElement('span', {}, game),
        );

        const checkbox = label.querySelector('input[type="checkbox"]');
        checkbox.addEventListener('change', (e) => toggleGameWatch(game, e.target.checked));

        container.appendChild(label);
    });
}

// Drag and drop handlers
function handleDragStart(e) {
    draggedElement = e.target;
    e.target.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/html', e.target.innerHTML);
}

function handleDragOver(e) {
    if (e.preventDefault) {
        e.preventDefault();
    }
    e.dataTransfer.dropEffect = 'move';

    const target = e.target.closest('.sortable-item');
    // only reorder within the list the item came from, never move it into another list
    if (target && target !== draggedElement && draggedElement && target.parentNode === draggedElement.parentNode) {
        const container = target.parentNode;
        const allItems = [...container.querySelectorAll('.sortable-item')];
        const draggedIndex = allItems.indexOf(draggedElement);
        const targetIndex = allItems.indexOf(target);

        if (draggedIndex < targetIndex) {
            target.parentNode.insertBefore(draggedElement, target.nextSibling);
        } else {
            target.parentNode.insertBefore(draggedElement, target);
        }
    }
    return false;
}

function handleDrop(e) {
    if (e.stopPropagation) {
        e.stopPropagation();
    }
    return false;
}

function handleDragEnd(e) {
    e.target.classList.remove('dragging');

    // Update the order in state
    const container = document.getElementById('selected-games-list');
    const items = container.querySelectorAll('.sortable-item');
    const newOrder = Array.from(items).map(item => item.dataset.game);

    state.settings.games_to_watch = newOrder;

    // Re-render to update priority numbers
    renderSelectedGames(newOrder);

    // Re-render channels list to apply updated filter
    renderChannels();

    // Save settings
    saveSettings();
}

// Marks a game as manually removed so autoAddLinkedGames() won't re-add it,
// or un-marks it once the user asks for it back.
function setAutoAddExcluded(gameName, excluded) {
    const list = state.settings.auto_add_excluded_games || [];
    const index = list.indexOf(gameName);
    if (excluded && index === -1) {
        list.push(gameName);
    } else if (!excluded && index > -1) {
        list.splice(index, 1);
    }
    state.settings.auto_add_excluded_games = list;
}

function toggleGameWatch(gameName, checked) {
    const games = state.settings.games_to_watch || [];

    if (checked && !games.includes(gameName)) {
        games.push(gameName);
        setAutoAddExcluded(gameName, false);
    } else if (!checked) {
        const index = games.indexOf(gameName);
        if (index > -1) {
            games.splice(index, 1);
        }
        setAutoAddExcluded(gameName, true);
    }

    state.settings.games_to_watch = games;
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function changeGamePriority(gameName, newIndex) {
    // Ported from upstream #94: lets a user jump a game straight to a
    // priority slot by typing a number, instead of only drag-reordering.
    if (!Number.isInteger(newIndex)) return;
    const games = [...(state.settings.games_to_watch || [])];
    const currentIndex = games.indexOf(gameName);

    if (currentIndex > -1) {
        games.splice(currentIndex, 1);

        // Ensure newIndex is within bounds
        newIndex = Math.max(0, Math.min(newIndex, games.length));
        games.splice(newIndex, 0, gameName);

        state.settings.games_to_watch = games;
        renderGamesToWatch();
        renderChannels();
        saveSettings();
    }
}

function removeGameFromWatch(gameName) {
    const games = state.settings.games_to_watch || [];
    const index = games.indexOf(gameName);
    if (index > -1) {
        games.splice(index, 1);
        setAutoAddExcluded(gameName, true);
        state.settings.games_to_watch = games;
        renderGamesToWatch();
        renderChannels();
        saveSettings();
    }
}

function sortGamesByEndDate() {
    const games = state.settings.games_to_watch || [];
    const campaigns = Object.values(state.campaigns);
    const getEarliestEnd = (gameName) => {
        const active = campaigns.filter(c =>
            c.game_name?.toLowerCase() === gameName.toLowerCase() && c.ends_at
            && c.eligible !== false && c.claimed_drops < c.total_drops && new Date(c.ends_at) > Date.now()
        );
        if (!active.length) return Infinity;
        return Math.min(...active.map(c => new Date(c.ends_at).getTime()));
    };
    const sorted = [...games].sort((a, b) => getEarliestEnd(a) - getEarliestEnd(b));
    if (sorted.every((g, i) => g === games[i])) return;
    // Display only: the miner already orders by deadline itself. Saving here made every
    // dashboard visit change games_to_watch and re-gather all channels.
    state.settings.games_to_watch = sorted;
    renderGamesToWatch();
    renderChannels();
}

function selectAllGames() {
    // Ported from upstream rangermix/TwitchDropsMiner #95: this used to
    // REPLACE games_to_watch outright from availableGames, which only fills
    // in as campaigns load -- clicking Select All before that finishes
    // wiped out every manually-added game not yet in availableGames (real
    // data loss). Merge instead, same idiom selectLinkedGames/
    // selectBadgeEmoteGames right below already use. Case-insensitive so
    // e.g. availableGames' lowercase 'rust' doesn't duplicate an existing
    // manually-cased 'Rust' entry.
    const current = state.settings.games_to_watch || [];
    const seen = new Set(current.map(g => g.toLowerCase()));
    const merged = [...current];
    for (const game of availableGames) {
        if (!seen.has(game.toLowerCase())) {
            seen.add(game.toLowerCase());
            merged.push(game);
        }
    }
    state.settings.games_to_watch = merged;
    state.settings.auto_add_excluded_games = [];
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function deselectAllGames() {
    state.settings.games_to_watch = [];
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function selectLinkedGames() {
    const linked = new Set(
        Object.values(state.campaigns)
            .filter(c => c.linked && c.game_name)
            .map(c => c.game_name)
    );
    const current = new Set(state.settings.games_to_watch || []);
    linked.forEach(g => { current.add(g); setAutoAddExcluded(g, false); });
    state.settings.games_to_watch = Array.from(current).sort();
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function selectBadgeEmoteGames() {
    const badgeEmoteGames = new Set();
    for (const camp of Object.values(state.campaigns)) {
        if (!camp.game_name || !camp.drops) continue;
        let hasFreeBadgeOrEmote = false;
        for (const drop of camp.drops) {
            if ((drop.required_subs || 0) > 0) continue;
            for (const benefit of (drop.benefits || [])) {
                const t = (benefit.type || '').toUpperCase();
                if (t === 'BADGE' || t === 'EMOTE') { hasFreeBadgeOrEmote = true; }
            }
        }
        if (hasFreeBadgeOrEmote) badgeEmoteGames.add(camp.game_name);
    }
    const current = new Set(state.settings.games_to_watch || []);
    badgeEmoteGames.forEach(g => { current.add(g); setAutoAddExcluded(g, false); });
    state.settings.games_to_watch = Array.from(current).sort();
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function addGameFromSearch() {
    const searchInput = document.getElementById('games-filter');
    const gameName = searchInput.value.trim();

    if (!gameName) {
        return;
    }

    const games = state.settings.games_to_watch || [];
    
    // Check if already selected
    if (games.includes(gameName)) {
        searchInput.value = ''; // Clear input if already added
        renderGamesToWatch(); // Just re-render to clear any filtering state if needed
        return;
    }

    // Add to selected games
    games.push(gameName);
    setAutoAddExcluded(gameName, false);
    state.settings.games_to_watch = games;

    // Add to available games set so it shows up in lists
    availableGames.add(gameName);

    // Clear search and update UI
    searchInput.value = '';
    renderGamesToWatch();
    renderChannels();
    saveSettings();
}

function flashTitle() {
    const originalTitle = document.title;
    let count = 0;
    const interval = setInterval(() => {
        document.title = count % 2 === 0 ? '🔔 Attention!' : originalTitle;
        count++;
        if (count >= 10) {
            document.title = originalTitle;
            clearInterval(interval);
        }
    }, 1000);
}

// ==================== API Functions ====================

async function selectChannel(channelId) {
    try {
        const response = await fetch(API_BASE + '/api/channels/select', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel_id: channelId })
        });

        if (!response.ok) {
            const errorData = await response.json();
            console.error('Failed to select channel:', errorData.detail || 'Unknown error');
            addConsoleLine(`Error selecting channel: ${errorData.detail || 'Unknown error'}`);
        }
    } catch (error) {
        console.error('Failed to select channel:', error);
        addConsoleLine(`Error selecting channel: ${error.message}`);
    }
}

async function exitManualMode() {
    try {
        const response = await fetch(API_BASE + '/api/mode/exit-manual', {
            method: 'POST'
        });

        const result = await response.json();
        if (!result.success) {
            console.log('Exit manual mode:', result.message || 'Already in automatic mode');
        }
    } catch (error) {
        console.error('Failed to exit manual mode:', error);
        addConsoleLine(`Error exiting manual mode: ${error.message}`);
    }
}

async function verifyProxy() {
    const proxyInput = document.getElementById('proxy-url');
    const proxyUrl = proxyInput ? proxyInput.value.trim() : '';
    const resultDiv = document.getElementById('proxy-verify-result');

    if (!resultDiv) return;

    // Reset display
    resultDiv.style.display = 'block';
    resultDiv.className = 'verify-result loading';
    resultDiv.textContent = tr('gui.settings.proxy_verifying', 'Verifying connection...');

    if (!proxyUrl) {
        resultDiv.className = 'verify-result error';
        resultDiv.textContent = tr('gui.settings.proxy_empty', 'Please enter a proxy URL first.');
        return;
    }

    try {
        const response = await fetch(API_BASE + '/api/settings/verify-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proxy: proxyUrl })
        });

        const data = await response.json();

        if (data.success) {
            resultDiv.className = 'verify-result success';
            resultDiv.textContent = `✓ ${data.message}`;
        } else {
            resultDiv.className = 'verify-result error';
            resultDiv.textContent = `✗ ${data.message}`;
        }
    } catch (error) {
        resultDiv.className = 'verify-result error';
        resultDiv.textContent = tr('gui.common.error', 'Error: {error}', { error: error.message });
    }
}

function renderPredChannels(channels) {
    const container = document.getElementById('pred-channels-tags');
    if (!container) return;
    container.innerHTML = '';
    channels.forEach(ch => {
        const tag = document.createElement('span');
        tag.style.cssText = 'display:inline-flex;align-items:center;gap:4px;background:#262B38;border-radius:12px;padding:3px 10px;font-size:0.85rem;';
        const name = document.createElement('span');
        name.textContent = ch;
        const btn = document.createElement('button');
        btn.textContent = '×';
        btn.style.cssText = 'background:none;border:none;color:#8991A6;cursor:pointer;font-size:1rem;padding:0;line-height:1;';
        btn.onclick = () => { tag.remove(); saveSettings(); };
        tag.appendChild(name);
        tag.appendChild(btn);
        container.appendChild(tag);
    });
}

function getPredChannels() {
    const container = document.getElementById('pred-channels-tags');
    if (!container) return [];
    return Array.from(container.querySelectorAll('span > span')).map(el => el.textContent.trim()).filter(Boolean);
}

function addPredChannel() {
    const input = document.getElementById('pred-channel-input');
    if (!input) return;
    const val = input.value.trim().toLowerCase();
    if (!val || !/^[a-z0-9_]{1,25}$/.test(val)) return;
    const existing = getPredChannels();
    if (existing.includes(val)) { input.value = ''; return; }
    renderPredChannels([...existing, val]);
    input.value = '';
    saveSettings();
}

document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && document.activeElement?.id === 'pred-channel-input') addPredChannel();
    if (e.key === 'Enter' && document.activeElement?.id === 'co-channel-input') addChannelOverride();
});

async function loadChannelOverrides(legacyStrategies = {}) {
    try {
        const resp = await fetch(API_BASE + '/api/streamer-overrides');
        const data = await resp.json();
        let overrides = data.overrides || {};
        if (Object.keys(overrides).length === 0 && Object.keys(legacyStrategies).length > 0) {
            for (const [ch, strat] of Object.entries(legacyStrategies)) {
                overrides[ch] = { bet_strategy: strat };
            }
        }
        renderChannelOverrides(overrides);
    } catch {}
}

function renderChannelOverrides(overrides) {
    const container = document.getElementById('channel-overrides-table');
    if (!container) return;
    container.innerHTML = '';
    const entries = Object.entries(overrides);
    if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:#8991A6;font-size:0.85rem;padding:4px 0;';
        empty.textContent = tr('gui.settings.predictions.no_overrides', 'No per-channel overrides configured.');
        container.appendChild(empty);
        return;
    }
    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:0.85rem;min-width:540px;';
    const thead = document.createElement('thead');
    const hrow = document.createElement('tr');
    hrow.style.cssText = 'color:#8991A6;text-align:left;';
    [
        tr('gui.settings.predictions.col_channel', 'Channel'),
        tr('gui.settings.predictions.col_strategy', 'Strategy'),
        tr('gui.settings.predictions.col_bet_pct', 'Bet%'),
        tr('gui.settings.predictions.col_max_pts', 'Max pts'),
        tr('gui.settings.predictions.col_min_balance', 'Min bal'),
        tr('gui.settings.predictions.col_delay', 'Delay(s)'),
        '',
    ].forEach(label => {
        const th = document.createElement('th');
        th.style.cssText = 'padding:4px 8px;';
        th.textContent = label;
        hrow.appendChild(th);
    });
    thead.appendChild(hrow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    entries.forEach(([ch, ov]) => tbody.appendChild(_buildOverrideRow(ch, ov)));
    table.appendChild(tbody);
    container.appendChild(table);
}

function _buildOverrideRow(channel, ov) {
    const tr = document.createElement('tr');
    tr.dataset.channel = channel;
    tr.style.cssText = 'border-top:1px solid #1B2029;';

    const tdCh = document.createElement('td');
    tdCh.style.cssText = 'padding:6px 8px;color:#ECEEF3;font-weight:500;white-space:nowrap;';
    tdCh.textContent = channel;
    tr.appendChild(tdCh);

    const tdStrat = document.createElement('td');
    tdStrat.style.cssText = 'padding:4px 6px;';
    const sel = document.createElement('select');
    sel.className = 'settings-select';
    sel.style.cssText = 'font-size:0.8rem;padding:2px 4px;';
    ['SMART','PERCENTAGE','HIGH_ODDS','MOST_VOTED'].forEach(s => {
        const opt = document.createElement('option');
        opt.value = s; opt.textContent = s;
        if ((ov.bet_strategy || 'SMART') === s) opt.selected = true;
        sel.appendChild(opt);
    });
    sel.onchange = () => _commitOverrideRow(tr);
    tdStrat.appendChild(sel);
    tr.appendChild(tdStrat);

    const numFields = [
        { key: 'bet_percentage',    val: ov.bet_percentage,    min: 1,   max: 100, step: 1   },
        { key: 'bet_max_points',    val: ov.bet_max_points,    min: 100, max: null, step: 100 },
        { key: 'bet_minimum_points',val: ov.bet_minimum_points,min: 0,   max: null, step: 100 },
        { key: 'bet_delay_seconds', val: ov.bet_delay_seconds, min: 5,   max: 120,  step: 5   },
    ];
    numFields.forEach(({ key, val, min, max, step }) => {
        const td = document.createElement('td');
        td.style.cssText = 'padding:4px 6px;';
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.className = 'settings-input';
        inp.style.cssText = 'font-size:0.8rem;width:72px;padding:2px 4px;';
        inp.dataset.key = key;
        inp.placeholder = tr('gui.settings.predictions.global_placeholder', '(global)');
        if (val !== undefined && val !== null) inp.value = val;
        inp.min = min;
        if (max !== null) inp.max = max;
        inp.step = step;
        inp.onchange = () => _commitOverrideRow(tr);
        td.appendChild(inp);
        tr.appendChild(td);
    });

    const tdRm = document.createElement('td');
    tdRm.style.cssText = 'padding:4px 6px;';
    const btn = document.createElement('button');
    btn.textContent = tr('gui.common.remove', 'Remove');
    btn.className = 'secondary-btn';
    btn.style.cssText = 'padding:2px 8px;font-size:0.8rem;color:#E5484D;border-color:#E5484D;white-space:nowrap;';
    btn.onclick = () => _removeChannelOverride(channel, tr);
    tdRm.appendChild(btn);
    tr.appendChild(tdRm);

    return tr;
}

async function _commitOverrideRow(tr) {
    const channel = tr.dataset.channel;
    const sel = tr.querySelector('select');
    const overrides = { bet_strategy: sel.value };
    tr.querySelectorAll('input[data-key]').forEach(inp => {
        const v = inp.value.trim();
        if (v !== '') {
            const n = parseFloat(v);
            if (!isNaN(n)) overrides[inp.dataset.key] = n;
        }
    });
    try {
        await fetch(API_BASE + '/api/streamer-overrides', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel, overrides })
        });
    } catch {}
    saveSettings();
}

async function _removeChannelOverride(channel, tr) {
    tr.remove();
    const container = document.getElementById('channel-overrides-table');
    if (container && !container.querySelector('tr[data-channel]')) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:#8991A6;font-size:0.85rem;padding:4px 0;';
        empty.textContent = tr('gui.settings.predictions.no_overrides', 'No per-channel overrides configured.');
        container.replaceChildren(empty);
    }
    try {
        await fetch(API_BASE + '/api/streamer-overrides', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel, overrides: {} })
        });
    } catch {}
    saveSettings();
}

function getChannelStrategies() {
    const result = {};
    const container = document.getElementById('channel-overrides-table');
    if (!container) return result;
    container.querySelectorAll('tr[data-channel]').forEach(tr => {
        const ch = tr.dataset.channel;
        const sel = tr.querySelector('select');
        if (ch && sel) result[ch] = sel.value;
    });
    return result;
}

function addChannelOverride() {
    const input = document.getElementById('co-channel-input');
    if (!input) return;
    const ch = input.value.trim().toLowerCase();
    if (!ch || !/^[a-z0-9_]{1,25}$/.test(ch)) return;
    const container = document.getElementById('channel-overrides-table');
    if (container && container.querySelector(`tr[data-channel="${ch}"]`)) { input.value = ''; return; }

    let tbody = container ? container.querySelector('tbody') : null;
    if (!tbody) {
        renderChannelOverrides({ [ch]: {} });
    } else {
        tbody.appendChild(_buildOverrideRow(ch, {}));
    }
    input.value = '';
    const newRow = container ? container.querySelector(`tr[data-channel="${ch}"]`) : null;
    if (newRow) _commitOverrideRow(newRow);
}

// Debounces the actual save: callers like sortGamesByEndDate() (called once per
// campaign from addCampaign() when auto_prioritize is on) or rapid reorder clicks
// used to fire one full POST /api/settings per call — up to N in a row on a single
// reconnect with N campaigns, each triggering a full backend reload pass. Coalesce
// bursts into a single trailing-edge save (thermalux/QFTFHT, Discord, 2026-08-27).
let _saveSettingsDebounceTimer = null;
function saveSettings() {
    if (_saveSettingsDebounceTimer !== null) clearTimeout(_saveSettingsDebounceTimer);
    _saveSettingsDebounceTimer = setTimeout(() => {
        _saveSettingsDebounceTimer = null;
        _saveSettingsNow();
    }, 400);
}

// The drop blacklist and ignored campaigns are saved on their own, at once:
// a settings_updated broadcast landing during saveSettings()' debounce (or
// while a confirm() dialog is open) would otherwise reset them to the server's
// old list before the save goes out, silently dropping the user's click.
async function saveSettingsPatch(patch) {
    try {
        await fetch(API_BASE + '/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch)
        });
    } catch (error) {
        console.error('Failed to save settings:', error);
    }
}

async function _saveSettingsNow() {
    if (!state.settingsLoaded) {
        // A change event fired (e.g. browser restoring form state on reload) before the
        // server's real settings arrived via initial_state — state.settings is still {}
        // at this point, so saving now would overwrite games_to_watch and friends with
        // empty defaults. Bail out; whatever triggered this will be reflected once
        // updateSettingsUI() runs and the user interacts with the UI again.
        console.warn('saveSettings() called before initial settings loaded — ignoring');
        return;
    }
    const settings = {
        dark_mode: document.getElementById('dark-mode').checked,
        // Falls back to the currently-applied language (not "") when the dropdown is
        // stuck on the "Failed to load languages" placeholder from a failed
        // /api/languages fetch — submitting "" here used to 500 the whole save.
        language: document.getElementById('language').value || state.settings.language,
        connection_quality: parseInt(document.getElementById('connection-quality').value),
        minimum_refresh_interval_minutes: parseInt(document.getElementById('minimum-refresh-interval').value),
        proxy: state.settings.proxy || '',
        games_to_watch: state.settings.games_to_watch || [],
        inventory_filters: getInventoryFilters(),
        inventory_list_view: document.getElementById('inventory-list-view')?.checked || false,
        inventory_sort: document.getElementById('inventory-sort')?.value || 'default',
        allow_unknown_link: document.getElementById('allow-unknown-link')?.checked || false,
        prefer_small_streamers: document.getElementById('prefer-small-streamers')?.checked || false,
        mining_benefits: {
            "DIRECT_ENTITLEMENT": document.getElementById('mining-benefit-item')?.checked,
            "BADGE": document.getElementById('mining-benefit-badge')?.checked,
            "EMOTE": document.getElementById('mining-benefit-emote')?.checked,
            "UNKNOWN": document.getElementById('mining-benefit-unknown')?.checked
        },
        discord_webhook_drops: document.getElementById('discord-webhook-drops')?.value || '',
        discord_webhook_points: document.getElementById('discord-webhook-points')?.value || '',
        discord_webhook_health: document.getElementById('discord-webhook-health')?.value || '',
        claim_channel_points: document.getElementById('claim-channel-points')?.checked ?? true,
        idle_channels: state.settings.idle_channels || [],
        idle_use_followed: document.getElementById('idle-use-followed')?.checked ?? false,
        idle_parallel: document.getElementById('idle-parallel')?.checked ?? true,
        preferred_games: state.settings.preferred_games || [],
        daily_watch_games: state.settings.daily_watch_games || [],
        daily_watch_minutes: parseInt(document.getElementById('daily-watch-minutes')?.value, 10) || 60,
        priority_list_only: document.getElementById('priority-list-only')?.checked ?? true,
        reward_priority_enabled: document.getElementById('reward-priority-enabled')?.checked ?? false,
        reward_priority: getRewardPriority(),
        auto_add_excluded_games: state.settings.auto_add_excluded_games || [],
        drop_name_blacklist: (document.getElementById('drop-blacklist-input')?.value || '')
            .split(',').map(s => s.trim()).filter(Boolean),
        scheduler_enabled: document.getElementById('scheduler-enabled')?.checked || false,
        scheduler_start: document.getElementById('scheduler-start')?.value || '22:00',
        scheduler_stop: document.getElementById('scheduler-stop')?.value || '08:00',
        auto_prioritize: document.getElementById('auto-prioritize-toggle')?.checked || false,
        auto_add_linked: document.getElementById('auto-add-linked-toggle')?.checked || false,
        tab_counter_enabled: document.getElementById('tab-counter-toggle')?.checked ?? true,
        make_predictions: document.getElementById('set-make-predictions')?.checked || false,
        bet_strategy: document.getElementById('set-bet-strategy')?.value || 'SMART',
        bet_percentage_gap: parseInt(document.getElementById('set-bet-gap')?.value) || 20,
        bet_percentage: parseInt(document.getElementById('set-bet-pct')?.value) || 5,
        bet_max_points: parseInt(document.getElementById('set-bet-max')?.value) || 50000,
        bet_minimum_points: parseInt(document.getElementById('set-bet-min')?.value) || 1000,
        bet_delay_seconds: parseInt(document.getElementById('set-bet-delay')?.value) || 30,
        prediction_channels: getPredChannels(),
        channel_strategies: getChannelStrategies(),
    };

    try {
        await fetch(API_BASE + '/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        });
        console.log('Settings saved automatically');
    } catch (error) {
        console.error('Failed to save settings:', error);
    }
}

async function loadPushConfig() {
    try {
        const resp = await fetch(API_BASE + '/api/push-config');
        const cfg = await resp.json();
        const pushToggle = document.getElementById('push-enabled-toggle');
        const soundToggle = document.getElementById('push-sound-toggle');
        const alertsToggle = document.getElementById('campaign-alerts-toggle');
        if (pushToggle) pushToggle.checked = !!cfg.push_notifications_enabled;
        if (soundToggle) soundToggle.checked = cfg.push_sound_enabled !== false;
        if (alertsToggle) alertsToggle.checked = cfg.campaign_end_alerts_enabled !== false;
    } catch (e) {
        console.error('Failed to load push config:', e);
    }
}

async function savePushConfig() {
    const pushToggle = document.getElementById('push-enabled-toggle');
    const soundToggle = document.getElementById('push-sound-toggle');
    const alertsToggle = document.getElementById('campaign-alerts-toggle');
    const payload = {
        push_notifications_enabled: pushToggle?.checked || false,
        push_sound_enabled: soundToggle?.checked !== false,
        campaign_end_alerts_enabled: alertsToggle?.checked !== false,
    };
    try {
        await fetch(API_BASE + '/api/push-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
    } catch (e) {
        console.error('Failed to save push config:', e);
    }
}

const REWARD_TYPE_DEFAULT_ORDER = ['DIRECT_ENTITLEMENT', 'BADGE', 'EMOTE', 'UNKNOWN'];

function getRewardPriority() {
    const saved = state.settings?.reward_priority;
    const valid = Array.isArray(saved) && saved.length === REWARD_TYPE_DEFAULT_ORDER.length
        && REWARD_TYPE_DEFAULT_ORDER.every(t => saved.includes(t));
    return valid ? saved.slice() : REWARD_TYPE_DEFAULT_ORDER.slice();
}

function rewardTypeLabel(type) {
    const f = state.translations?.gui?.inventory?.filters || {};
    const labels = {
        DIRECT_ENTITLEMENT: f.item || 'Item',
        BADGE: f.badge || 'Badge',
        EMOTE: f.emote || 'Emote',
        UNKNOWN: f.other || 'Other',
    };
    return labels[type] || type;
}

function renderRewardPriority() {
    const list = document.getElementById('reward-priority-list');
    if (!list) return;
    const order = getRewardPriority();
    list.replaceChildren();
    order.forEach((type, i) => {
        const row = document.createElement('div');
        row.className = 'sortable-item reward-priority-item';
        const rank = document.createElement('span');
        rank.className = 'reward-priority-rank';
        rank.textContent = String(i + 1);
        const name = document.createElement('span');
        name.className = 'reward-priority-name';
        name.textContent = rewardTypeLabel(type);
        row.append(rank, name);
        [['▲', -1, 'gui.settings.move_up', 'Move up'], ['▼', 1, 'gui.settings.move_down', 'Move down']].forEach(([glyph, delta, key, fb]) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'reward-priority-move';
            btn.textContent = glyph;
            btn.title = tr(key, fb);
            btn.setAttribute('aria-label', tr(key, fb) + ': ' + rewardTypeLabel(type));
            btn.disabled = i + delta < 0 || i + delta >= order.length;
            btn.addEventListener('click', () => moveRewardPriority(i, delta));
            row.appendChild(btn);
        });
        list.appendChild(row);
    });
}

function moveRewardPriority(index, delta) {
    const order = getRewardPriority();
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    state.settings.reward_priority = order;
    renderRewardPriority();
    saveSettings();
}

let pauseTicker = null;

function formatPauseRemaining(ms) {
    const totalMin = Math.max(1, Math.ceil(ms / 60000));
    if (totalMin < 60) return tr('gui.quick_controls.pause_min_left', '{n} min left', { n: totalMin });
    const h = Math.floor(totalMin / 60), m = totalMin % 60;
    return tr('gui.quick_controls.pause_hm_left', '{h} h {m} min left', { h, m });
}

function renderPauseResumeText() {
    const btn = document.getElementById('pause-resume-btn');
    if (!btn || !state.paused) return;
    const small = btn.querySelector('small');
    if (!small) return;
    if (state.pausedUntil) {
        const left = state.pausedUntil - Date.now();
        const hhmm = new Date(state.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        small.textContent = tr('gui.quick_controls.paused_until', 'Paused until {time} · {left}', {
            time: hhmm, left: formatPauseRemaining(left),
        });
    } else {
        small.textContent = tr('gui.quick_controls.resume_desc', 'Click to resume');
    }
}

function updatePauseState(paused, pausedUntilTs) {
    state.paused = paused;
    state.pausedUntil = paused && pausedUntilTs ? pausedUntilTs * 1000 : null;
    closePauseMenu();
    if (pauseTicker) { clearInterval(pauseTicker); pauseTicker = null; }
    const btn = document.getElementById('pause-resume-btn');
    if (!btn) return;
    const strong = btn.querySelector('strong');
    const small = btn.querySelector('small');
    const icon = btn.querySelector('.qc-icon');
    if (paused) {
        if (icon) icon.textContent = '▶';
        if (strong) strong.textContent = tr('gui.quick_controls.resume_label', 'Resume');
        renderPauseResumeText();
        if (state.pausedUntil) pauseTicker = setInterval(renderPauseResumeText, 15000);
        btn.classList.add('qc-btn--active');
    } else {
        if (icon) icon.textContent = '⏸';
        if (strong) strong.textContent = tr('gui.quick_controls.pause_label', 'Pause');
        if (small) small.textContent = tr('gui.quick_controls.pause_desc', 'Pause / resume the miner');
        btn.classList.remove('qc-btn--active');
    }
}

function closePauseMenu() {
    document.getElementById('pause-menu')?.remove();
    document.removeEventListener('mousedown', onPauseMenuOutside, true);
    document.removeEventListener('keydown', onPauseMenuKey, true);
    window.removeEventListener('resize', closePauseMenu);
}

function onPauseMenuOutside(e) {
    const menu = document.getElementById('pause-menu');
    const btn = document.getElementById('pause-resume-btn');
    if (menu && !menu.contains(e.target) && !(btn && btn.contains(e.target))) closePauseMenu();
}

function onPauseMenuKey(e) {
    if (e.key === 'Escape') closePauseMenu();
}

function openPauseMenu() {
    if (document.getElementById('pause-menu')) { closePauseMenu(); return; }
    const btn = document.getElementById('pause-resume-btn');
    if (!btn) return;
    const options = [
        ['10m', tr('gui.quick_controls.pause_10m', 'For 10 minutes')],
        ['1h', tr('gui.quick_controls.pause_1h', 'For 1 hour')],
        ['midnight', tr('gui.quick_controls.pause_midnight', 'Until midnight')],
        ['indefinite', tr('gui.quick_controls.pause_indefinite', 'Until I resume')],
    ];
    const menu = document.createElement('div');
    menu.id = 'pause-menu';
    menu.className = 'pause-menu';
    menu.setAttribute('role', 'menu');
    options.forEach(([duration, label]) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'pause-menu-item';
        item.setAttribute('role', 'menuitem');
        item.textContent = label;
        item.addEventListener('click', () => pauseMiner(duration));
        menu.appendChild(item);
    });
    document.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    const mh = menu.offsetHeight;
    menu.style.minWidth = r.width + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    const below = r.bottom + 6;
    menu.style.top = (below + mh > window.innerHeight - 8 ? Math.max(8, r.top - mh - 6) : below) + 'px';
    document.addEventListener('mousedown', onPauseMenuOutside, true);
    document.addEventListener('keydown', onPauseMenuKey, true);
    window.addEventListener('resize', closePauseMenu);
    menu.querySelector('.pause-menu-item')?.focus();
}

async function pauseMiner(duration) {
    closePauseMenu();
    try {
        const resp = await fetch('/api/pause', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ duration }),
        });
        const data = await resp.json();
        updatePauseState(data.paused, data.paused_until);
    } catch (e) {
        console.error('Failed to pause:', e);
    }
}

async function togglePause() {
    if (!state.paused) { openPauseMenu(); return; }
    try {
        const resp = await fetch('/api/resume', { method: 'POST' });
        const data = await resp.json();
        updatePauseState(data.paused, null);
    } catch (e) {
        console.error('Failed to resume:', e);
    }
}

async function testWebhook(type) {
    const id = `discord-webhook-${type}`;
    const url = document.getElementById(id)?.value.trim();
    if (!url) { alert(tr('gui.settings.webhook_missing', 'No webhook URL set.')); return; }
    try {
        const resp = await fetch(API_BASE + '/api/settings/test-webhook', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });
        const data = await resp.json();
        alert(data.success ? '✅ ' + data.message : '❌ ' + data.message);
    } catch (e) {
        alert(tr('gui.common.request_failed', '❌ Request failed: {error}', { error: e.message }));
    }
}

async function fetchAndPopulateLanguages() {
    try {
        const response = await fetch(API_BASE + '/api/languages');
        const data = await response.json();

        const languageSelect = document.getElementById('language');
        if (!languageSelect) {
            console.warn('Language select element not found');
            return;
        }

        // Clear existing options
        languageSelect.innerHTML = '';

        // Populate with available languages
        data.available.forEach(lang => {
            const option = document.createElement('option');
            option.value = lang;
            option.textContent = lang;
            languageSelect.appendChild(option);
        });

        // Set current language
        if (data.current) {
            languageSelect.value = data.current;
        }
    } catch (error) {
        console.error('Failed to fetch languages:', error);
        const languageSelect = document.getElementById('language');
        if (languageSelect) {
            languageSelect.replaceChildren(makeElement('option', { value: '' }, tr('gui.settings.languages_failed', 'Failed to load languages')));
        }
        addConsoleLine('Error: Unable to fetch available languages. Please check your connection or try again later.');
    }
}

async function fetchAndApplyTranslations() {
    try {
        const response = await fetch(API_BASE + '/api/translations');
        const data = await response.json();

        state.translations = data;
        applyTranslations(data);
        // On page load, the 'initial_state' socket event (settings, wanted items,
        // channels, campaigns, etc.) commonly arrives and renders before this
        // fetch resolves - those render functions read state.translations at
        // render time and fall back to hardcoded English text when it's still
        // {}, then never get re-run by applyTranslations() itself. Re-render
        // them now that translations are actually available (using the state
        // already cached by their original render call), so a page reload
        // doesn't get stuck showing English until some unrelated event happens
        // to re-render them again.
        renderGamesToWatch();
        renderChannels();
        renderInventory();
        renderWantedItems(_wantedTree);
        console.log('Translations applied for language:', data.language_name);
    } catch (error) {
        console.error('Failed to fetch translations:', error);
    }
}

function setTabLabel(button, text) {
    const label = button.querySelector('.tab-label');
    (label || button).textContent = text;
    if (button.classList.contains('active')) document.getElementById('page-title').textContent = text;
}

function openSidebar() {
    document.body.classList.add('sidebar-open');
    document.getElementById('sidebar-toggle').setAttribute('aria-expanded', 'true');
    // Keep keyboard/screen-reader focus inside the drawer while it covers the page.
    document.querySelector('.app-main').inert = true;
    document.querySelector('#sidebar .tab-button.active, #sidebar .tab-button, #sidebar .acc-tab-btn')?.focus();
}

// Phones get the five sections in a fixed bottom bar; the drawer (opened from
// the top bar's accounts button) then only holds the account list.
const PHONE_QUERY = window.matchMedia('(max-width: 768px)');

function placeNav() {
    const nav = document.querySelector('nav.tabs');
    const target = PHONE_QUERY.matches
        ? document.getElementById('bottom-nav')
        : document.querySelector('#sidebar .sidebar-brand');
    if (PHONE_QUERY.matches) {
        if (nav.parentElement !== target) target.appendChild(nav);
    } else if (nav.previousElementSibling !== target) {
        target.after(nav);
    }
    document.getElementById('sidebar-toggle').setAttribute(
        'aria-label', PHONE_QUERY.matches ? 'Switch account' : 'Open navigation');
}

function closeSidebar() {
    const wasOpen = document.body.classList.contains('sidebar-open');
    document.body.classList.remove('sidebar-open');
    document.getElementById('sidebar-toggle').setAttribute('aria-expanded', 'false');
    document.querySelector('.app-main').inert = false;
    if (wasOpen) document.getElementById('sidebar-toggle').focus();
}

/**
 * Look up a translation by its dotted key path (e.g. "gui.common.add") in the
 * currently loaded language file, falling back to the given English text.
 * {placeholders} in the result are replaced from `vars`.
 */
function tr(path, fallback, vars) {
    let text = path.split('.').reduce(
        (node, key) => (node && node[key] !== undefined ? node[key] : undefined),
        state.translations
    );
    if (typeof text !== 'string') text = fallback;
    if (vars) {
        for (const [key, value] of Object.entries(vars)) text = text.split(`{${key}}`).join(String(value));
    }
    return text;
}

/**
 * Show the current game under the status line. The game name is remembered so
 * applyTranslations() can re-render the "Game:" label after a language switch.
 */
function setStatusGame(game) {
    state.statusGame = game || null;
    const gameEl = document.getElementById('status-game');
    if (!gameEl) return;
    if (game) {
        gameEl.textContent = tr('gui.progress.game', 'Game:') + ' ' + game;
        gameEl.style.display = '';
    } else {
        gameEl.textContent = '';
        gameEl.style.display = 'none';
    }
}

/**
 * Pick a plural form. `few` is optional and only used for languages that have
 * a separate form for 2-4 (e.g. Czech "2 dropy" vs "5 dropů"); otherwise `many`.
 */
function pluralForm(n, one, few, many) {
    if (n === 1) return one;
    if (n >= 2 && n <= 4 && few) return few;
    return many;
}

function dropWordFor(n) {
    return pluralForm(n, tr('gui.inventory.drop_singular', 'drop'), tr('gui.inventory.drop_few', null), tr('gui.inventory.drop_plural', 'drops'));
}

function dropsLeftText(n) {
    return tr('gui.inventory.drops_left_format', '{count} {drops} left', { count: n, drops: dropWordFor(n) });
}

/**
 * Apply translations to static markup that declares its key in index.html:
 * data-i18n (text), data-i18n-title, data-i18n-placeholder, data-i18n-aria-label.
 * Elements whose key is missing from the language file keep their English text.
 */
function applyDataI18n() {
    const bind = (attr, apply) => {
        document.querySelectorAll(`[${attr}]`).forEach(el => {
            const text = tr(el.getAttribute(attr), null);
            if (typeof text === 'string') apply(el, text);
        });
    };
    bind('data-i18n', (el, text) => { el.textContent = text; });
    bind('data-i18n-title', (el, text) => { el.title = text; });
    bind('data-i18n-placeholder', (el, text) => { el.placeholder = text; });
    bind('data-i18n-aria-label', (el, text) => { el.setAttribute('aria-label', text); });
}

function applyTranslations(t) {
    // Update tab buttons
    const tabButtons = {
        'main': document.querySelector('[data-tab="main"]'),
        'inventory': document.querySelector('[data-tab="inventory"]'),
        'settings': document.querySelector('[data-tab="settings"]'),
        'help': document.querySelector('[data-tab="help"]'),
        'analytics': document.querySelector('[data-tab="analytics"]'),
    };

    if (tabButtons.main && t.gui?.tabs) setTabLabel(tabButtons.main, t.gui.tabs.main);
    const accountsTitle = document.getElementById('sidebar-accounts-title');
    if (accountsTitle && t.gui?.sidebar?.accounts) accountsTitle.textContent = t.gui.sidebar.accounts;
    if (tabButtons.inventory && t.gui?.tabs) setTabLabel(tabButtons.inventory, t.gui.tabs.inventory);
    if (tabButtons.settings && t.gui?.tabs) setTabLabel(tabButtons.settings, t.gui.tabs.settings);
    if (tabButtons.help && t.gui?.tabs) setTabLabel(tabButtons.help, t.gui.tabs.help);
    if (tabButtons.analytics && t.gui?.tabs) setTabLabel(tabButtons.analytics, t.gui.tabs.analytics ?? 'Analytics');

    // Update Main tab - Login section
    const mainTab = document.getElementById('main-tab');
    if (mainTab && t.gui?.login) {
        const loginHeader = mainTab.querySelector('.login-panel h2');
        if (loginHeader) loginHeader.textContent = t.gui.login.name;

        const loginStatus = document.getElementById('login-status');
        if (loginStatus?.hasAttribute('translation-key')) loginStatus.textContent = t.login?.status?.[loginStatus.getAttribute('translation-key')];

        // Update login form placeholders
        const usernameInput = document.getElementById('username');
        if (usernameInput) usernameInput.placeholder = t.gui.login.username;

        const passwordInput = document.getElementById('password');
        if (passwordInput) passwordInput.placeholder = t.gui.login.password;

        const twofaInput = document.getElementById('2fa-token');
        if (twofaInput) twofaInput.placeholder = t.gui.login.twofa_code;

        const loginButton = document.getElementById('login-button');
        if (loginButton) loginButton.textContent = t.gui.login.button;

        // Update login-helper panel text
        if (t.login?.browser_login) {
            const bl = t.login.browser_login;
            const set = (id, text) => { const el = document.getElementById(id); if (el && text) el.textContent = text; };
            set('login-helper-copy', bl.helper_copy);
            set('login-helper-download', bl.helper_download);
            set('login-helper-py-hint', bl.helper_py_hint);
            set('login-helper-http-warning', bl.helper_http_warning);
        }
    }

    // Update Progress section
    if (mainTab && t.gui?.progress) {
        // ID: progress-header
        const progressHeader = document.getElementById('progress-header');
        if (progressHeader) progressHeader.textContent = t.gui.progress.name;

        const noDropMsg = document.getElementById('no-drop-message');
        if (noDropMsg) noDropMsg.textContent = t.gui.progress.no_drop;

    }

    // Update Console section
    if (mainTab && t.gui) {
        // ID: console-header
        const consoleHeader = document.getElementById('console-header');
        if (consoleHeader) consoleHeader.textContent = t.gui.output;
    }

    // Update Channels section
    if (mainTab && t.gui?.channels) {
        // ID: channels-header
        const channelsHeader = document.getElementById('channels-header');
        if (channelsHeader) channelsHeader.textContent = t.gui.channels.name;
        // Channel list will re-render with translated empty messages
        renderChannels();
    }

    // Update Inventory tab
    const inventoryTab = document.getElementById('inventory-tab');
    if (inventoryTab && t.gui?.inventory) {
        // Inventory will re-render with translated status and empty messages
        renderInventory();
    }

    // Update Settings tab
    const settingsTab = document.getElementById('settings-tab');
    if (settingsTab && t.gui?.settings) {
        // Use IDs for robust selection
        const generalHeader = document.getElementById('settings-general-header');
        if (generalHeader) generalHeader.textContent = t.gui.settings.general.name;

        const benefitsHeader = document.getElementById('settings-benefits-header');
        if (benefitsHeader && t.gui.settings.mining_benefits) benefitsHeader.textContent = t.gui.settings.mining_benefits;

        const gamesHeader = document.getElementById('settings-games-header');
        if (gamesHeader) gamesHeader.textContent = t.gui.settings.games_to_watch;

        const actionsHeader = document.getElementById('settings-actions-header');
        if (actionsHeader) actionsHeader.textContent = t.gui.settings.actions;

        const darkModeLabel = settingsTab.querySelector('label:has(#dark-mode)');
        if (darkModeLabel) {
            const checkbox = darkModeLabel.querySelector('input');
            darkModeLabel.textContent = '';
            darkModeLabel.appendChild(checkbox);
            darkModeLabel.appendChild(document.createTextNode(' ' + t.gui.settings.general.dark_mode));
        }

        const connQualityLabel = settingsTab.querySelector('label:has(#connection-quality)');
        if (connQualityLabel) {
            const input = connQualityLabel.querySelector('input');
            connQualityLabel.textContent = t.gui.settings.connection_quality + ' ';
            connQualityLabel.appendChild(input);
        }

        const refreshLabel = settingsTab.querySelector('label:has(#minimum-refresh-interval)');
        if (refreshLabel) {
            const input = refreshLabel.querySelector('input');
            refreshLabel.textContent = t.gui.settings.minimum_refresh + ' ';
            refreshLabel.appendChild(input);
        }

        const benefitsHelp = document.getElementById('settings-benefits-help');
        if (benefitsHelp && t.gui.settings.mining_benefits_help) benefitsHelp.textContent = t.gui.settings.mining_benefits_help;

        const notifHeader = document.getElementById('settings-notifications-header');
        if (notifHeader && t.gui.settings.notifications_header) notifHeader.textContent = t.gui.settings.notifications_header;
        const pushLabel = document.getElementById('settings-push-enabled-label');
        if (pushLabel && t.gui.settings.push_enabled) pushLabel.textContent = t.gui.settings.push_enabled;
        const soundLabel = document.getElementById('settings-push-sound-label');
        if (soundLabel && t.gui.settings.push_sound) soundLabel.textContent = t.gui.settings.push_sound;
        const alertLabel = document.getElementById('settings-campaign-alerts-label');
        if (alertLabel && t.gui.settings.campaign_end_alerts_enabled) alertLabel.textContent = t.gui.settings.campaign_end_alerts_enabled;

        const gamesHelp = document.getElementById('settings-games-help');
        if (gamesHelp) gamesHelp.textContent = t.gui.settings.games_help;

        const searchInput = document.getElementById('games-filter');
        if (searchInput) searchInput.placeholder = t.gui.settings.search_games;

        const selectAllBtn = document.getElementById('select-all-btn');
        if (selectAllBtn) selectAllBtn.textContent = t.gui.settings.select_all;

        const deselectAllBtn = document.getElementById('deselect-all-btn');
        if (deselectAllBtn) deselectAllBtn.textContent = t.gui.settings.deselect_all;

        const addGameBtn = document.getElementById('add-game-btn');
        if (addGameBtn && t.gui.settings.add_game) addGameBtn.textContent = t.gui.settings.add_game;

        const selectedGamesHeader = settingsTab.querySelector('.selected-games h3');
        if (selectedGamesHeader) selectedGamesHeader.textContent = t.gui.settings.selected_games;

        const availableGamesHeader = settingsTab.querySelector('.available-games h3');
        if (availableGamesHeader) availableGamesHeader.textContent = t.gui.settings.available_games;

        const reloadBtn = document.getElementById('reload-btn');
        if (reloadBtn) reloadBtn.textContent = t.gui.settings.reload_campaigns;

        // Re-render games to watch with translated empty messages
        renderGamesToWatch();

        // Discord Bot section
        if (t.gui?.settings?.discord_bot) {
            const db = t.gui.settings.discord_bot;
            const dbHeader = document.getElementById('settings-discord-bot-header');
            if (dbHeader) dbHeader.textContent = db.header;
            const dbDesc = document.getElementById('settings-discord-bot-desc');
            if (dbDesc) dbDesc.textContent = db.description;
            const dbExpires = document.getElementById('settings-discord-bot-expires');
            if (dbExpires) dbExpires.textContent = db.expires;
            const dbGenBtn = document.getElementById('bot-generate-btn');
            if (dbGenBtn && !dbGenBtn.disabled) dbGenBtn.textContent = db.generate_code;
            const setText = (id, v) => { const el = document.getElementById(id); if (el && v) el.textContent = v; };
            setText('bot-connect-btn', db.connect);
            setText('bot-link-copy-btn', db.copy_command);
            setText('bot-link-expires', db.expires);
            setText('bot-advanced-summary', db.advanced);
            setText('bot-link-disconnect-btn', db.disconnect);
            const dbRevokeBtn = document.getElementById('bot-revoke-btn');
            if (dbRevokeBtn) dbRevokeBtn.textContent = db.disconnect;
            const dbInviteText = document.getElementById('settings-discord-bot-invite-text');
            if (dbInviteText) dbInviteText.textContent = db.invite_bot;
        }

        const s = t.gui.settings;

        // Channel Points section
        const cpHeader = document.getElementById('settings-cp-header');
        if (cpHeader && s.channel_points_section) cpHeader.textContent = s.channel_points_section;
        const cpAutoLabel = document.getElementById('settings-cp-autoclaim-label');
        if (cpAutoLabel && s.channel_points_auto_claim) cpAutoLabel.textContent = s.channel_points_auto_claim;
        const cpAutoHelp = document.getElementById('settings-cp-autoclaim-help');
        if (cpAutoHelp && s.channel_points_auto_claim_help) cpAutoHelp.textContent = s.channel_points_auto_claim_help;

        // Discord Notifications section
        const discordNotifHeader = document.getElementById('settings-discord-notif-header');
        if (discordNotifHeader && s.discord_notifications) discordNotifHeader.textContent = s.discord_notifications;
        const dropsWebhookLabel = document.getElementById('settings-drops-webhook-label');
        if (dropsWebhookLabel && s.discord_drops_webhook_label) dropsWebhookLabel.textContent = s.discord_drops_webhook_label;
        const dropsWebhookHelp = document.getElementById('settings-drops-webhook-help');
        if (dropsWebhookHelp && s.discord_drops_webhook_help) dropsWebhookHelp.textContent = s.discord_drops_webhook_help;
        const pointsWebhookLabel = document.getElementById('settings-points-webhook-label');
        if (pointsWebhookLabel && s.discord_points_webhook_label) pointsWebhookLabel.textContent = s.discord_points_webhook_label;
        const pointsWebhookHelp = document.getElementById('settings-points-webhook-help');
        if (pointsWebhookHelp && s.discord_points_webhook_help) pointsWebhookHelp.textContent = s.discord_points_webhook_help;
        const testDropsBtn = document.getElementById('test-drops-webhook-btn');
        if (testDropsBtn && s.test_webhook) testDropsBtn.textContent = s.test_webhook;
        const testPointsBtn = document.getElementById('test-points-webhook-btn');
        if (testPointsBtn && s.test_webhook) testPointsBtn.textContent = s.test_webhook;

        // Proxy section
        const proxyLabel = document.getElementById('settings-proxy-label');
        if (proxyLabel && s.proxy_url_label) proxyLabel.textContent = s.proxy_url_label;
        const setProxyBtn = document.getElementById('set-proxy-btn');
        if (setProxyBtn && s.set_proxy) setProxyBtn.textContent = s.set_proxy;
        const verifyProxyBtn = document.getElementById('verify-proxy-btn');
        if (verifyProxyBtn && s.verify_proxy) verifyProxyBtn.textContent = s.verify_proxy;
        const proxyHelp = document.getElementById('settings-proxy-help');
        if (proxyHelp && s.proxy_url_help) proxyHelp.textContent = s.proxy_url_help;

        // Idle Watch section
        const idleHeader = document.getElementById('settings-idle-header');
        if (idleHeader && s.idle_watch) idleHeader.textContent = s.idle_watch;
        const idleHelp = document.getElementById('settings-idle-help');
        if (idleHelp && s.idle_watch_help) idleHelp.textContent = s.idle_watch_help;
        const idleAutoLabel = document.getElementById('settings-idle-auto-label');
        if (idleAutoLabel && s.idle_auto_followed) idleAutoLabel.textContent = s.idle_auto_followed;
        const idleAutoHelp = document.getElementById('settings-idle-auto-help');
        if (idleAutoHelp && s.idle_auto_followed_help) idleAutoHelp.textContent = s.idle_auto_followed_help;
        const idleChannelInput = document.getElementById('idle-channel-input');
        if (idleChannelInput && s.idle_channel_placeholder) idleChannelInput.placeholder = s.idle_channel_placeholder;
        const idleAddBtn = document.getElementById('idle-channel-add-btn');
        if (idleAddBtn && s.idle_channel_add) idleAddBtn.textContent = s.idle_channel_add;

        // Drop Name Blacklist section
        const blacklistHeader = document.getElementById('settings-blacklist-header');
        if (blacklistHeader && s.blacklist) blacklistHeader.textContent = s.blacklist;
        const blacklistHelp = document.getElementById('settings-blacklist-help');
        if (blacklistHelp && s.blacklist_help) blacklistHelp.textContent = s.blacklist_help;

        // Blacklisted Drop IDs section
        const blacklistIdsHeader = document.getElementById('settings-blacklist-ids-header');
        if (blacklistIdsHeader && s.blacklist_ids_header) blacklistIdsHeader.textContent = s.blacklist_ids_header;
        const blacklistIdsHelp = document.getElementById('settings-blacklist-ids-help');
        if (blacklistIdsHelp && s.blacklist_ids_help) blacklistIdsHelp.textContent = s.blacklist_ids_help;

        // Blacklisted Games section (DogancanYr, Discord, 2026-08-26: "language keys
        // are missing" — this had no i18n key at all, English text hardcoded in the
        // DOM regardless of selected language; falls back to that hardcoded text for
        // languages that don't have the key yet)
        const blacklistGamesHeader = document.getElementById('settings-blacklist-games-header');
        if (blacklistGamesHeader && s.blacklisted_games_header) blacklistGamesHeader.textContent = s.blacklisted_games_header;
        const blacklistGamesHelp = document.getElementById('settings-blacklist-games-help');
        if (blacklistGamesHelp && s.blacklisted_games_help) blacklistGamesHelp.textContent = s.blacklisted_games_help;

        // Bet Gap % label (Predictions settings)
        const betGapLabel = document.getElementById('settings-bet-gap-label');
        if (betGapLabel && s.bet_percentage_gap_label) betGapLabel.textContent = s.bet_percentage_gap_label;

        // Scheduler section
        const schedulerHeader = document.getElementById('settings-scheduler-header');
        if (schedulerHeader && s.scheduler) schedulerHeader.textContent = s.scheduler;
        const schedulerHelp = document.getElementById('settings-scheduler-help');
        if (schedulerHelp && s.scheduler_help) schedulerHelp.textContent = s.scheduler_help;
        const schedulerEnableLabel = document.getElementById('settings-scheduler-enable-label');
        if (schedulerEnableLabel && s.scheduler_enable) schedulerEnableLabel.textContent = s.scheduler_enable;
        const schedulerFrom = document.getElementById('settings-scheduler-from');
        if (schedulerFrom && s.scheduler_active_from) schedulerFrom.textContent = s.scheduler_active_from;
        const schedulerUntil = document.getElementById('settings-scheduler-until');
        if (schedulerUntil && s.scheduler_active_until) schedulerUntil.textContent = s.scheduler_active_until;
        const schedulerTimesHelp = document.getElementById('settings-scheduler-times-help');
        if (schedulerTimesHelp && s.scheduler_times_help) schedulerTimesHelp.textContent = s.scheduler_times_help;

        // Discord bot channel config texts
        const botNotifChannelsLabel = document.getElementById('settings-bot-notif-channels-label');
        if (botNotifChannelsLabel && s.bot_notification_channels) botNotifChannelsLabel.textContent = s.bot_notification_channels;
        const botSetchannelHint = document.getElementById('settings-bot-setchannel-hint');
        if (botSetchannelHint && s.bot_setchannel_hint) {
            botSetchannelHint.textContent = '';
            const code = document.createElement('code');
            code.textContent = '/setchannel';
            botSetchannelHint.appendChild(document.createTextNode('Use '));
            botSetchannelHint.appendChild(code);
            botSetchannelHint.appendChild(document.createTextNode(' in Discord to set channels.'));
            // If translation doesn't match default, override with plain text
            if (s.bot_setchannel_hint !== 'Use /setchannel in Discord to set channels.') {
                botSetchannelHint.textContent = s.bot_setchannel_hint;
            }
        }

        // Add Account button and placeholder
        const addAccountBtn = document.getElementById('add-account-btn');
        if (addAccountBtn && s.add_account) addAccountBtn.textContent = s.add_account;
        const newAccountLabel = document.getElementById('new-account-label');
        if (newAccountLabel && s.account_label_placeholder) newAccountLabel.placeholder = s.account_label_placeholder;
    }

    // Update System section (now inside settings tab)
    if (t.gui?.system) {
        const sys = t.gui.system;
        const systemHeader = document.getElementById('system-header');
        if (systemHeader) systemHeader.textContent = sys.header;
        const systemAccountsHeader = document.getElementById('system-accounts-header');
        if (systemAccountsHeader && sys.accounts_header) systemAccountsHeader.textContent = sys.accounts_header;
        const systemMinerHeader = document.getElementById('system-miner-header');
        if (systemMinerHeader) systemMinerHeader.textContent = sys.miner_header;
        const systemMinerDesc = document.getElementById('system-miner-desc');
        if (systemMinerDesc) systemMinerDesc.textContent = sys.miner_desc;
        const systemReloadBtn = document.getElementById('system-reload-btn');
        if (systemReloadBtn) systemReloadBtn.textContent = sys.reload_btn;
        const systemRestartHeader = document.getElementById('system-restart-header');
        if (systemRestartHeader) systemRestartHeader.textContent = sys.restart_header;
        const systemRestartDesc = document.getElementById('system-restart-desc');
        if (systemRestartDesc) systemRestartDesc.textContent = sys.restart_desc;
        const systemRestartBtn = document.getElementById('system-restart-btn');
        if (systemRestartBtn) systemRestartBtn.textContent = sys.restart_btn;
        const systemSessionHeader = document.getElementById('system-session-header');
        if (systemSessionHeader) systemSessionHeader.textContent = sys.session_header;
        const systemSessionDesc = document.getElementById('system-session-desc');
        if (systemSessionDesc) systemSessionDesc.textContent = sys.session_desc;
        const systemLogoutBtn = document.getElementById('system-logout-btn');
        if (systemLogoutBtn) systemLogoutBtn.textContent = sys.logout_btn;
        const systemTwitchLogoutHeader = document.getElementById('system-twitch-logout-header');
        if (systemTwitchLogoutHeader) systemTwitchLogoutHeader.textContent = sys.twitch_logout_header;
        const systemTwitchLogoutDesc = document.getElementById('system-twitch-logout-desc');
        if (systemTwitchLogoutDesc) systemTwitchLogoutDesc.textContent = sys.twitch_logout_desc;
        const systemTwitchLogoutBtn = document.getElementById('system-twitch-logout-btn');
        if (systemTwitchLogoutBtn) systemTwitchLogoutBtn.textContent = sys.twitch_logout_btn;
    }

    // Update Analytics tab
    if (t.gui?.analytics) {
        const a = t.gui.analytics;
        const statsHeader = document.getElementById('analytics-stats-header');
        if (statsHeader) statsHeader.textContent = a.stats_header;
        const totalLabel = document.getElementById('analytics-total-label');
        if (totalLabel) totalLabel.textContent = a.total_claims;
        const gamesLabel = document.getElementById('analytics-games-label');
        if (gamesLabel) gamesLabel.textContent = a.games_label;
        const lastLabel = document.getElementById('analytics-last-label');
        if (lastLabel) lastLabel.textContent = a.channel_points || 'Channel Points';
        const byGameHeader = document.getElementById('analytics-by-game-header');
        if (byGameHeader) byGameHeader.textContent = a.claims_by_game;
        const cpHeader = document.getElementById('analytics-cp-header');
        if (cpHeader) cpHeader.textContent = a.channel_points;
        const cpRefreshBtn = document.getElementById('cp-tab-refresh-btn');
        if (cpRefreshBtn) cpRefreshBtn.textContent = a.refresh;
        const cpFilterAllBtn = document.getElementById('cp-filter-all-btn');
        if (cpFilterAllBtn && a.channel_filter_all) cpFilterAllBtn.textContent = a.channel_filter_all;
        const cpFilterFollowedBtn = document.getElementById('cp-filter-followed-btn');
        if (cpFilterFollowedBtn && a.channel_filter_followed) cpFilterFollowedBtn.textContent = a.channel_filter_followed;
        const cpFilterSubscribedBtn = document.getElementById('cp-filter-subscribed-btn');
        if (cpFilterSubscribedBtn && a.channel_filter_subscribed) cpFilterSubscribedBtn.textContent = a.channel_filter_subscribed;
        const cpFilterGroup = document.getElementById('cp-channel-filter-group');
        if (cpFilterGroup && a.channel_filter_title) cpFilterGroup.title = a.channel_filter_title;
        // Empty-state text depends on the current filter mode too (three
        // different messages), so it's owned by renderChannelPointsTab() itself
        // rather than being force-set here — this just makes sure it re-renders with
        // whatever text the newly-applied language provides.
        renderChannelPointsTab();
        const historyHeader = document.getElementById('analytics-history-header');
        if (historyHeader) historyHeader.textContent = a.drop_history;
        const historyRefreshBtn = document.getElementById('history-refresh-btn');
        if (historyRefreshBtn) historyRefreshBtn.textContent = a.refresh;
        const historyEmpty = document.getElementById('history-empty');
        if (historyEmpty) historyEmpty.textContent = a.no_history;
    }

    // Update Help tab
    // NOTE: the Help tab was redesigned into a long-form multi-topic wiki
    // (see .help-wiki / .help-section markup in index.html) that reuses a
    // handful of header IDs (help-about-header, help-howto-header,
    // help-features-header, help-notes-header) left over from the old
    // simple-list Help layout for unrelated purposes now (e.g. help-notes-header
    // is the "do not watch streams" warning box, not an "Important Notes"
    // heading). Overwriting their textContent here used to blow away the
    // icon + heading markup inside them on every language load. The wiki
    // content itself is intentionally left English-only (see i18n audit
    // notes) — only the "Contents" nav label is translated.
    const helpContentsLabel = document.getElementById('help-contents-label');
    if (helpContentsLabel && t.gui?.help?.contents) helpContentsLabel.textContent = t.gui.help.contents;
    const helpContentsTitle = document.getElementById('help-contents-title');
    if (helpContentsTitle && t.gui?.help?.contents) helpContentsTitle.textContent = t.gui.help.contents;

    // Update Footer
    if (t.gui?.footer) {
        const loadingText = t.gui.footer.loading || 'Loading...';
        const currentVersionEl = document.getElementById('current-version');
        // Only update if it's the specific "Loading..." text to avoid overwriting the fetched version
        if (currentVersionEl && currentVersionEl.textContent === 'Loading...') {
            currentVersionEl.textContent = loadingText;
        }

        const footerVersionText = document.getElementById('footer-version-text');
        if (footerVersionText) {
            const versionLabel = t.gui.footer.version || 'Version:';
            const span = document.getElementById('current-version'); // Need to re-fetch or preserve
            footerVersionText.textContent = versionLabel + ' ';
            // Re-finding the span because textContent wiped it from parent
            if (span) footerVersionText.appendChild(span);
        }
    }

    // Update Badges tooltips
    if (t.gui?.badges) {
        const manualBadge = document.getElementById('manual-mode-badge');
        if (manualBadge && t.gui.badges.manual) manualBadge.title = t.gui.badges.manual.title;

        const autoBadge = document.getElementById('auto-mode-badge');
        if (autoBadge && t.gui.badges.auto) autoBadge.title = t.gui.badges.auto.title;

        const proxyBadge = document.getElementById('proxy-indicator');
        if (proxyBadge && t.gui.badges.proxy) proxyBadge.title = t.gui.badges.proxy.title; // Note: append logic in updateSettingsUI overrides this
    }

    // Update Wanted Drops Panel
    if (mainTab && t.gui?.wanted) {
        // ID: wanted-header
        const wantedHeader = document.getElementById('wanted-header');
        if (wantedHeader) wantedHeader.textContent = t.gui.wanted.name;
        updateWantedOrderHint();
        // Re-render wanted items to update empty message
        // Since we don't store wanted items in state globally (only receives them), we rely on updateWantedItems triggering render
    }

    // Update Main tab stat cards (Drops Today / Drops Total / Points Today)
    if (t.gui?.main_stats) {
        const ms = t.gui.main_stats;
        const dropsTodayLabel = document.getElementById('stat-drops-today-label');
        if (dropsTodayLabel && ms.drops_today) dropsTodayLabel.textContent = ms.drops_today;
        const dropsTotalLabel = document.getElementById('stat-drops-total-label');
        if (dropsTotalLabel && ms.drops_total) dropsTotalLabel.textContent = ms.drops_total;
        const pointsTodayLabel = document.getElementById('stat-points-today-label');
        if (pointsTodayLabel && ms.points_today) pointsTodayLabel.textContent = ms.points_today;
        const dropsTodayCard = document.getElementById('stat-drops-today-card');
        if (dropsTodayCard && ms.drops_today_card_title) dropsTodayCard.title = ms.drops_today_card_title;
    }

    // Update Quick Controls panel (only updates title/labels when the buttons
    // are in their default, non-toggled state — pause/resume toggling has its
    // own live text managed by updatePauseState()).
    if (t.gui?.quick_controls) {
        const qc = t.gui.quick_controls;
        const setQcBtn = (id, title, label, desc) => {
            const btn = document.getElementById(id);
            if (!btn) return;
            if (title) btn.title = title;
            const strong = btn.querySelector('strong');
            const small = btn.querySelector('small');
            if (strong && label) strong.textContent = label;
            if (small && desc) small.textContent = desc;
        };
        setQcBtn('qc-skip-btn', qc.skip_title, qc.skip_label, qc.skip_desc);
        setQcBtn('qc-check-drops-btn', qc.check_drops_title, qc.check_drops_label, qc.check_drops_desc);
        setQcBtn('qc-idle-btn', qc.idle_title, qc.idle_label, qc.idle_desc);
        setQcBtn('qc-switch-btn', qc.switch_title, qc.switch_label, qc.switch_desc);
        // Pause/resume: only set the default "Pause" state here; if mining is
        // currently paused, updatePauseState(true) (driven by live status,
        // called elsewhere) will overwrite this with the "Resume" wording.
        if (!state.paused) setQcBtn('pause-resume-btn', qc.pause_title, qc.pause_label, qc.pause_desc);
        // The defaults above don't know the miner's current state (mining /
        // idle) - re-apply the state-dependent labels in the new language.
        updateQCButtons(document.getElementById('status-text')?.textContent || '');
    }

    // Update "Manage Accounts" trigger button in the header
    if (t.gui?.accounts_manager) {
        const amBtn = document.getElementById('manage-accounts-btn');
        if (amBtn) {
            if (t.gui.accounts_manager.trigger_btn) amBtn.textContent = t.gui.accounts_manager.trigger_btn;
            if (t.gui.accounts_manager.trigger_btn_title) amBtn.title = t.gui.accounts_manager.trigger_btn_title;
        }
    }

    // Update Inventory Filters (re-using existing inventoryTab variable if available, or just querying)
    // Note: inventoryTab was declared above in "Update Inventory Status" section
    // But since that might be in a different block or not, let's be safe and just query element directly without const redeclaration if it conflicts.
    // However, looking at the code, the previous declaration was likely in the same function scope.
    // Simplest fix: use the existing element or re-query without 'const' if needed, but best to just use the one we have.
    // Actually, looking at the view_file, there was 'const inventoryTab' around line 1639.
    // So I should just reuse that variable or use a different name.

    if (inventoryTab && t.gui?.inventory?.filters) {
        const f = t.gui.inventory.filters;
        const updateLabel = (id, text) => {
            const el = document.getElementById(id)?.parentElement.querySelector('span');
            if (el) el.textContent = text;
        };
        updateLabel('filter-active', f.active);
        updateLabel('filter-not-linked', f.not_linked);
        // filter-upcoming is hidden (bare input, no label wrapper) — skip to avoid corrupting filter-active label
        updateLabel('filter-expired', f.expired);
        updateLabel('filter-finished', f.finished);
        updateLabel('filter-benefit-item', f.item);
        updateLabel('filter-benefit-badge', f.badge);
        updateLabel('filter-benefit-emote', f.emote);
        updateLabel('filter-benefit-other', f.other);

        const clearBtn = document.getElementById('clear-filters-btn');
        if (clearBtn) clearBtn.textContent = f.clear;

        const searchInput = document.getElementById('games-filter');
        if (searchInput) searchInput.placeholder = f.search_placeholder;

        // Update Mining Benefit Labels in Settings (re-using inventory filter keys)
        // IDs: mining-benefit-item, mining-benefit-badge, mining-benefit-emote, mining-benefit-unknown
        updateLabel('mining-benefit-item', f.item);
        updateLabel('mining-benefit-badge', f.badge);
        updateLabel('mining-benefit-emote', f.emote);
        updateLabel('mining-benefit-unknown', f.other);
        renderRewardPriority();
    }

    // Update header elements
    if (t.gui?.header) {
        const languageLabel = document.querySelector('.language-selector span');
        if (languageLabel) languageLabel.textContent = t.gui.header.language;

        const statusText = document.getElementById('status-text');
        if (statusText && statusText.textContent === 'Initializing...') {
            statusText.textContent = t.gui.header.initializing;
        }

        // Update connection indicator
        const connIndicator = document.getElementById('connection-indicator');
        if (connIndicator) {
            const txt = connIndicator.querySelector('.conn-text');
            const label = state.connected
                ? (t.gui.websocket.connected || 'Connected')
                : (t.gui.websocket.disconnected || 'Disconnected');
            if (txt) txt.textContent = ' ' + label;
            else connIndicator.textContent = '● ' + label;
        }
    }

    // Static markup bound via data-i18n attributes (see applyDataI18n)
    applyDataI18n();
    renderIntegrity();
    // Re-render the "Game:" line under the status in the new language
    if (state.statusGame) setStatusGame(state.statusGame);
}

async function reloadCampaigns() {
    try {
        await fetch(API_BASE + '/api/reload', { method: 'POST' });
        // Status will update via Socket.IO when backend starts operation
    } catch (error) {
        console.error('Failed to reload:', error);
    }
}


// ==================== Predictions ====================

let predHistoryFullList = [];
let predHistoryPage = 1;

async function loadPredictions() {
    try {
        const resp = await fetch(API_BASE + "/api/predictions");
        const data = await resp.json();
        predHistoryFullList = data.predictions || [];
        predHistoryPage = 1;
        renderPredictions(predHistoryFullList);
    } catch(e) {}
}

function renderPredictions(preds) {
    const wins = preds.filter(p => p.result === "WIN").length;
    const losses = preds.filter(p => p.result === "LOSE").length;
    const net = preds.filter(p => ["WIN", "LOSE"].includes(p.result)).reduce((s, p) => s + (p.points_won || 0) - (p.points_bet || 0), 0);
    const winRate = wins + losses > 0 ? Math.round(wins / (wins + losses) * 100) : 0;
    const refunded = preds.filter(p => p.result === "REFUNDED").length;
    const unknown = preds.filter(p => p.result === "UNKNOWN");
    const unknownStaked = unknown.reduce((s, p) => s + (p.points_bet || 0), 0);
    const summaryEl = document.getElementById("pred-summary");
    if (summaryEl) {
        summaryEl.replaceChildren();
        [{ label: tr('gui.analytics.pred_total', 'Total'), value: preds.length }, { label: tr('gui.analytics.pred_win_rate', 'Win Rate'), value: `${winRate}%` }, { label: tr('gui.analytics.pred_net', 'Net'), value: (net >= 0 ? "+" : "") + tr('gui.common.points_short', '{points} pts', { points: net.toLocaleString() }), color: net >= 0 ? "#1DA980" : "#E5484D" },
            ...(refunded ? [{ label: tr('gui.analytics.pred_refunded', 'Refunded'), value: refunded }] : []),
            ...(unknown.length ? [{ label: tr('gui.analytics.pred_unknown', 'Unknown'), value: tr('gui.analytics.pred_unknown_value', '{count} ({points} pts staked)', { count: unknown.length, points: unknownStaked.toLocaleString() }) }] : [])]
            .forEach(c => { const div = document.createElement("div"); div.className = "stat-card"; if (c.color) div.style.color = c.color; div.textContent = `${c.label}: ${c.value}`; summaryEl.appendChild(div); });
    // net per strategy, so modes can be compared on the same account
    const byStrategy = {};
    preds.filter(p => ["WIN", "LOSE"].includes(p.result)).forEach(p => {
        const k = p.strategy || "?";
        byStrategy[k] = (byStrategy[k] || 0) + (p.points_won || 0) - (p.points_bet || 0);
    });
    if (summaryEl && Object.keys(byStrategy).length > 1) {
        Object.entries(byStrategy).forEach(([k, v]) => {
            const div = document.createElement("div");
            div.className = "stat-card";
            div.style.color = v >= 0 ? "#1DA980" : "#E5484D";
            div.textContent = `${k}: ${v >= 0 ? "+" : "−"}${Math.abs(v).toLocaleString()} pts`;
            summaryEl.appendChild(div);
        });
    }
    }
    renderPredictionChannelNet(preds);
    const tbody = document.getElementById("pred-tbody");
    if (!tbody) return;
    tbody.replaceChildren();
    const pageStart = (predHistoryPage - 1) * HISTORY_PAGE_SIZE;
    preds.slice(pageStart, pageStart + HISTORY_PAGE_SIZE).forEach(p => {
        const color = p.result === "WIN" ? "#1DA980" : p.result === "LOSE" ? "#E5484D" : "#8991A6";
        const tr = document.createElement("tr");
        tr.className = "pred-row";
        const netWon = p.result === "WIN" ? (p.points_won || 0) - (p.points_bet || 0) : 0;
        const wonText = p.result === "WIN" ? `+${netWon.toLocaleString()}` : p.result === "LOSE" ? `−${(p.points_bet || 0).toLocaleString()}` : "—";
        const tsText = p.ts
            ? `${new Date(p.ts).toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" })} ${new Date(p.ts).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" })}`
            : "—";
        const resultText = p.result || "PENDING";
        const resultTitle = resultText === "UNKNOWN"
            ? (state.translations?.gui?.analytics?.unknown_result_tooltip
                || "Result unknown — the app didn't see this prediction resolve (bot restart, disconnect, or channel went offline before it concluded).")
            : "";
        [
            { text: tsText, cls: "pred-cell-time" },
            { text: p.channel || "—", cls: "pred-cell-channel" },
            { text: p.title ? p.title.slice(0, 40) : "—", label: "Prediction" },
            { text: p.outcome_chosen || "—", label: "Selection" },
            { text: (p.points_bet || 0).toLocaleString(), label: "Bet" },
            { text: resultText, style: `color:${color};font-weight:600`, title: resultTitle, label: "Result" },
            { text: wonText, style: `color:${color}`, label: "Won" },
        ].forEach(c => {
            const td = document.createElement("td");
            if (c.cls) td.className = c.cls;
            if (c.style) td.style.cssText = c.style;
            td.textContent = c.text;
            if (c.title) td.title = c.title;
            if (c.label) td.dataset.label = c.label;
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });

    renderPager(document.getElementById("pred-pager"), preds.length, HISTORY_PAGE_SIZE, predHistoryPage, (page) => {
        predHistoryPage = page;
        renderPredictions(predHistoryFullList);
    });
}

// Net per channel (won - staked on decided bets; refunded/unknown/pending don't count), worst first.
let predChannelsExpanded = false;
const PRED_CHANNELS_SHOWN = 8;
function renderPredictionChannelNet(preds) {
    const box = document.getElementById("pred-channel-table");
    if (!box) return;
    const byChannel = {};
    preds.forEach(p => {
        if (!["WIN", "LOSE"].includes(p.result)) return;
        const c = byChannel[p.channel || "—"] ||= { bets: 0, wins: 0, net: 0 };
        c.bets++;
        if (p.result === "WIN") c.wins++;
        c.net += (p.points_won || 0) - (p.points_bet || 0);
    });
    const rows = Object.entries(byChannel).sort((a, b) => a[1].net - b[1].net);
    box.replaceChildren();
    if (!rows.length) return;
    const title = document.createElement("h3");
    title.className = "pred-channels-title";
    title.textContent = tr('gui.analytics.pred_by_channel', 'Result per channel');
    box.appendChild(title);
    const biggest = Math.max(...rows.map(([, c]) => Math.abs(c.net)), 1);
    const shown = predChannelsExpanded ? rows : rows.slice(0, PRED_CHANNELS_SHOWN);
    shown.forEach(([channel, c]) => {
        const row = document.createElement("div");
        row.className = "pred-channel-row";
        const name = document.createElement("span");
        name.className = "pred-channel-name";
        name.textContent = channel;
        const meta = document.createElement("span");
        meta.className = "pred-channel-meta";
        meta.textContent = tr('gui.analytics.pred_channel_meta', '{bets} bets · {rate}% won', { bets: c.bets, rate: Math.round(c.wins / c.bets * 100) });
        const bar = document.createElement("span");
        bar.className = "pred-channel-bar";
        const fill = document.createElement("span");
        fill.className = c.net >= 0 ? "up" : "down";
        fill.style.width = `${Math.max(2, Math.abs(c.net) / biggest * 100)}%`;
        bar.appendChild(fill);
        const net = document.createElement("span");
        net.className = "pred-channel-net " + (c.net >= 0 ? "up" : "down");
        net.textContent = (c.net >= 0 ? "+" : "−") + Math.abs(c.net).toLocaleString();
        row.append(name, meta, bar, net);
        box.appendChild(row);
    });
    if (rows.length > PRED_CHANNELS_SHOWN) {
        const more = document.createElement("button");
        more.className = "btn-secondary pred-channels-more";
        more.textContent = predChannelsExpanded
            ? tr('gui.analytics.pred_show_less', 'Show less')
            : tr('gui.analytics.pred_show_all', 'Show all {n} channels', { n: rows.length });
        more.addEventListener("click", () => { predChannelsExpanded = !predChannelsExpanded; renderPredictionChannelNet(preds); });
        box.appendChild(more);
    }
}

// ==================== Analytics Chart ====================

let analyticsChart = null;
let analyticsCurrentChannel = "";
let analyticsCurrentDays = 7;
let analyticsTabInited = false;

async function loadAnalytics(channel, days) {
    analyticsCurrentChannel = channel;
    analyticsCurrentDays = days;
    try {
        const resp = await fetch(API_BASE + `/api/analytics/points?channel=${encodeURIComponent(channel)}&days=${days}`);
        const data = await resp.json();
        const snapshots = (data.channels || {})[channel] || [];
        const labels = snapshots.map(p => new Date(p.ts).toLocaleString());
        const values = snapshots.map(p => p.balance);
        const canvas = document.getElementById("analytics-chart");
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (analyticsChart) analyticsChart.destroy();
        analyticsChart = new Chart(ctx, { type: "line", data: { labels, datasets: [{ label: channel || "Points", data: values, borderColor: "#A970FF", backgroundColor: "rgba(191,148,255,0.14)", tension: 0.3, pointRadius: snapshots.length > 100 ? 0 : 3, fill: true }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: "#8991A6", maxTicksLimit: 8 }, grid: { color: "#262B38" } }, y: { ticks: { color: "#8991A6" }, grid: { color: "#262B38" } } } } });
    } catch(e) {}
}

// Channel points accrue just from watching — being subscribed is a separate
// relationship entirely. Fetched/cached server-side (one Helix check per
// tracked channel), so this just loads whatever the backend already has.
async function loadSubscribedChannels(force) {
    try {
        const resp = await fetch(API_BASE + `/api/analytics/subscribed-channels${force ? '?refresh=1' : ''}`);
        const data = await resp.json();
        state.subscribedChannels = new Set((data.channels || []).map(c => c.toLowerCase()));
    } catch (e) {
        // Leave subscribedChannels as-is (null on first failure) — filters
        // fall back to "show all" rather than hard-failing when null.
    }
}

// Following is a much lower bar than subscribing (free, one click) so it's
// far more likely to actually have overlap with the channel-points history.
// Reuses the same GQL-backed fetch idle-watch's "Auto: use followed channels"
// already relies on, cached/fetched server-side the same way as subscriptions.
async function loadFollowedChannels(force) {
    try {
        const resp = await fetch(API_BASE + `/api/analytics/followed-channels${force ? '?refresh=1' : ''}`);
        const data = await resp.json();
        state.followedChannels = new Set((data.channels || []).map(c => c.toLowerCase()));
    } catch (e) {
        // Leave followedChannels as-is (null on first failure) — filters
        // fall back to "show all" rather than hard-failing when null.
    }
}

// Only list channels that actually have data points in the selected range —
// the backend always returns a key per known channel even when the filtered
// snapshot list for that range is empty, which used to leave an empty
// channel selected (flat, data-less chart) by default.
async function populateAnalyticsChannelSelect(days, preferChannel) {
    const sel = document.getElementById("analytics-channel");
    if (!sel) return null;
    try {
        const resp = await fetch(API_BASE + `/api/analytics/points?days=${days}`);
        const data = await resp.json();
        let channels = Object.entries(data.channels || {})
            .filter(([, snaps]) => snaps.length > 0)
            .sort((a, b) => b[1].length - a[1].length)
            .map(([ch]) => ch);
        if (state.analyticsChannelFilter === 'followed' && state.followedChannels) {
            channels = channels.filter(ch => state.followedChannels.has(ch.toLowerCase()));
        } else if (state.analyticsChannelFilter === 'subscribed' && state.subscribedChannels) {
            channels = channels.filter(ch => state.subscribedChannels.has(ch.toLowerCase()));
        }
        sel.replaceChildren(...channels.map(ch => { const opt = document.createElement("option"); opt.value = ch; opt.textContent = ch; return opt; }));
        const chosen = channels.includes(preferChannel) ? preferChannel : (channels[0] || "");
        if (chosen) sel.value = chosen;
        return chosen || null;
    } catch (e) { return null; }
}

async function refreshAnalyticsChannelFilter() {
    renderChannelPointsTab();
    const chosen = await populateAnalyticsChannelSelect(analyticsCurrentDays, analyticsCurrentChannel);
    if (chosen) loadAnalytics(chosen, analyticsCurrentDays);
    else {
        // Filtered down to nothing — clear the stale chart instead of leaving
        // a previously-selected (now hidden) channel's data on screen.
        if (analyticsChart) { analyticsChart.destroy(); analyticsChart = null; }
        analyticsCurrentChannel = "";
    }
}

function _setActiveChannelFilterBtn() {
    document.querySelectorAll('#cp-channel-filter-group .range-btn').forEach(b => {
        b.classList.toggle('active-range', b.dataset.filter === state.analyticsChannelFilter);
    });
}

async function initAnalyticsTab() {
    _setActiveChannelFilterBtn();
    if (analyticsTabInited) { loadAnalytics(analyticsCurrentChannel, analyticsCurrentDays); return; }
    analyticsTabInited = true;
    const sel = document.getElementById("analytics-channel");
    if (!sel) return;
    await Promise.all([loadSubscribedChannels(), loadFollowedChannels()]);
    renderChannelPointsTab();
    const chosen = await populateAnalyticsChannelSelect(analyticsCurrentDays, analyticsCurrentChannel);
    if (chosen) loadAnalytics(chosen, analyticsCurrentDays);
    sel.addEventListener("change", () => loadAnalytics(sel.value, analyticsCurrentDays));
    document.querySelectorAll(".analytics-chart-col .range-btn").forEach(btn => {
        btn.addEventListener("click", async () => {
            document.querySelectorAll(".analytics-chart-col .range-btn").forEach(b => b.classList.remove("active-range"));
            btn.classList.add("active-range");
            const days = parseInt(btn.dataset.days);
            const chosen = await populateAnalyticsChannelSelect(days, analyticsCurrentChannel);
            if (chosen) loadAnalytics(chosen, days);
        });
    });
    document.querySelectorAll('#cp-channel-filter-group .range-btn').forEach(btn => {
        btn.addEventListener("click", () => {
            state.analyticsChannelFilter = btn.dataset.filter;
            localStorage.setItem('tdm_analytics_channel_filter', state.analyticsChannelFilter);
            _setActiveChannelFilterBtn();
            refreshAnalyticsChannelFilter();
        });
    });
}

// ==================== Tab Management ====================

// ==================== Account / Instance Data Loaders ====================
// Top-level (not nested in a DOMContentLoaded closure) so they're callable
// from switchTab() and openAccountsManagerModal()'s call chain alike.

// Instance management
async function loadInstances() {
    const listEl = document.getElementById('instances-list');
    const statusEl = document.getElementById('instances-status');
    const warningEl = document.getElementById('instances-proxy-warning');
    if (!listEl) return;
    try {
        const r = await fetch('/api/instances');
        const data = await r.json();
        if (warningEl) warningEl.style.display = data.proxy_warning ? 'block' : 'none';
        // Auto-provisioning (pm2+nginx) only works on the maintainer's own VPS —
        // hide it everywhere else so self-hosters only see the option that
        // actually works for them (registering an already-running instance).
        const spawnBox = document.getElementById('spawn-instance-box');
        if (spawnBox) spawnBox.style.display = data.spawn_supported ? '' : 'none';
        const addBtn = document.getElementById('add-instance-btn');
        if (addBtn) addBtn.style.display = data.autoprovision_enabled ? '' : 'none';
        const instances = data.instances || [];
        listEl.innerHTML = '';
        instances.forEach(inst => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border-color);';
            const isActive = inst.n === ACC_NUM;
            const namePart = document.createElement('span');
            namePart.style.cssText = 'flex:1;font-size:.88rem;font-weight:600;';
            namePart.textContent = inst.label;
            const portBadge = document.createElement('span');
            portBadge.style.cssText = 'font-size:.75rem;color:var(--text-secondary);background:var(--bg-secondary);padding:2px 7px;border-radius:4px;';
            portBadge.textContent = inst.base_url ? new URL(instBase(inst)).host : `:${inst.port}`;
            const switchBtn = document.createElement('button');
            switchBtn.className = isActive ? 'btn-secondary' : 'btn-primary';
            switchBtn.style.cssText = 'padding:4px 10px;font-size:.8rem;width:auto;';
            switchBtn.textContent = isActive ? 'Active' : 'Switch';
            switchBtn.disabled = isActive;
            switchBtn.onclick = () => switchAccount(inst);
            row.appendChild(namePart);
            row.appendChild(portBadge);
            row.appendChild(switchBtn);
            if (inst.n > 1) {
                const rmBtn = document.createElement('button');
                rmBtn.className = 'btn-secondary';
                rmBtn.style.cssText = 'padding:4px 10px;font-size:.8rem;width:auto;color:#E5484D;border-color:#E5484D;';
                rmBtn.textContent = '✕';
                rmBtn.title = tr('gui.system.instance_remove_title', 'Remove instance');
                rmBtn.onclick = async () => {
                    if (!confirm(tr('gui.system.instance_remove_confirm', 'Remove Account {n}? The process will be stopped. Data is preserved.', { n: inst.n }))) return;
                    rmBtn.disabled = true;
                    if (statusEl) { statusEl.textContent = tr('gui.system.instance_removing', 'Removing instance {n}...', { n: inst.n }); statusEl.style.display = 'block'; }
                    const res = await fetch(`/api/instances/${inst.n}`, { method: 'DELETE' });
                    if (res.ok) {
                        if (statusEl) { statusEl.textContent = tr('gui.system.instance_removed', 'Instance {n} removed. Reloading...', { n: inst.n }); }
                        setTimeout(() => { loadInstanceTabs(); loadInstances(); if (statusEl) statusEl.style.display = 'none'; }, 2000);
                    } else {
                        const err = await res.json().catch(() => ({}));
                        if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: err.detail || tr('gui.common.failed', 'Failed') }); statusEl.style.display = 'block'; }
                        rmBtn.disabled = false;
                    }
                };
                row.appendChild(rmBtn);
            }
            listEl.appendChild(row);
        });
    } catch(e) {
        console.error('loadInstances failed:', e);
        if (listEl) listEl.textContent = tr('gui.system.instances_load_failed', 'Failed to load instances.');
    }
}

// Account management
async function loadAccounts() {
    const listEl = document.getElementById('accounts-list');
    const statusEl = document.getElementById('accounts-status');
    if (!listEl) return;
    try {
        const r = await fetch(API_BASE + '/api/accounts');
        const data = await r.json();
        listEl.replaceChildren();
        if (data.accounts.length === 0) {
            const msg = document.createElement('div');
            msg.textContent = tr('gui.system.no_accounts', 'No accounts saved yet.');
            msg.style.cssText = 'font-size:0.82rem;color:var(--text-secondary);padding:4px 0;';
            listEl.appendChild(msg);
            return;
        }
        data.accounts.forEach(acc => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border-color);';

            // Name display / inline edit
            const nameEl = document.createElement('span');
            nameEl.textContent = acc.label;
            nameEl.style.cssText = 'flex:1;font-size:0.88rem;font-weight:500;';
            row.appendChild(nameEl);

            // Edit pencil button
            const editBtn = document.createElement('button');
            editBtn.textContent = '✏️';
            editBtn.title = tr('gui.common.rename', 'Rename');
            editBtn.style.cssText = 'font-size:0.75rem;padding:2px 6px;border-radius:4px;border:1px solid var(--border-color);background:transparent;color:var(--text-secondary);cursor:pointer;';
            editBtn.addEventListener('click', () => {
                // Replace nameEl with inline input
                const input = document.createElement('input');
                input.type = 'text';
                input.value = acc.label;
                input.maxLength = 40;
                input.style.cssText = 'flex:1;background:#12151D;border:1px solid #A970FF;border-radius:4px;padding:2px 8px;color:var(--text-primary);font-size:0.85rem;outline:none;';
                row.replaceChild(input, nameEl);
                editBtn.style.display = 'none';
                input.focus();
                input.select();

                const save = async () => {
                    const newLabel = input.value.trim();
                    if (!newLabel || newLabel === acc.label) { loadAccounts(); return; }
                    try {
                        const r = await fetch(API_BASE + `/api/accounts/${encodeURIComponent(acc.label)}`, {
                            method: 'PATCH',
                            headers: {'Content-Type':'application/json'},
                            body: JSON.stringify({new_label: newLabel}),
                        });
                        if (!r.ok) throw new Error(await r.text());
                        loadAccounts();
                    } catch (e) {
                        if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); statusEl.style.display = 'block'; statusEl.style.color = '#E5484D'; }
                        loadAccounts();
                    }
                };
                input.addEventListener('blur', save);
                input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') loadAccounts(); });
            });
            row.appendChild(editBtn);

            if (acc.active) {
                const badge = document.createElement('span');
                badge.textContent = tr('gui.system.account_active', 'Active');
                badge.style.cssText = 'font-size:0.72rem;font-weight:600;color:#A970FF;background:rgba(191,148,255,0.16);padding:2px 8px;border-radius:20px;';
                row.appendChild(badge);
            }

            if (!acc.has_cookies) {
                const warn = document.createElement('span');
                warn.textContent = tr('gui.system.not_logged_in', 'Not logged in');
                warn.style.cssText = 'font-size:0.72rem;color:#C8850A;';
                row.appendChild(warn);
            }

            if (!acc.active) {
                const switchBtn = document.createElement('button');
                switchBtn.textContent = tr('gui.common.switch', 'Switch');
                switchBtn.style.cssText = 'font-size:0.78rem;padding:3px 10px;border-radius:4px;border:1px solid var(--border-color);background:transparent;color:var(--text-primary);cursor:pointer;';
                switchBtn.addEventListener('click', async () => {
                    if (!confirm(tr('gui.system.switch_confirm', 'Switch to account "{label}"? The miner will restart.', { label: acc.label }))) return;
                    try {
                        await fetch(API_BASE + '/api/accounts/switch', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({label: acc.label}) });
                        if (statusEl) { statusEl.textContent = tr('gui.system.switched', 'Switched to {label}, restarting...', { label: acc.label }); statusEl.style.display = 'block'; statusEl.style.color = '#1DA980'; }
                    } catch (e) {
                        if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); statusEl.style.display = 'block'; statusEl.style.color = '#E5484D'; }
                    }
                });
                row.appendChild(switchBtn);

                const delBtn = document.createElement('button');
                delBtn.textContent = '✕';
                delBtn.style.cssText = 'font-size:0.78rem;padding:3px 8px;border-radius:4px;border:1px solid var(--border-color);background:transparent;color:#E5484D;cursor:pointer;';
                delBtn.addEventListener('click', async () => {
                    if (!confirm(tr('gui.system.delete_confirm', 'Delete account "{label}"?', { label: acc.label }))) return;
                    try {
                        await fetch(API_BASE + `/api/accounts/${encodeURIComponent(acc.label)}`, { method: 'DELETE' });
                        loadAccounts();
                    } catch (e) {
                        if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); statusEl.style.display = 'block'; statusEl.style.color = '#E5484D'; }
                    }
                });
                row.appendChild(delBtn);
            }

            listEl.appendChild(row);
        });
    } catch (e) {
        if (statusEl) { statusEl.textContent = tr('gui.system.accounts_load_failed', 'Error loading accounts.'); statusEl.style.display = 'block'; }
    }
}

function switchTab(tabName) {
    // Hide all tabs
    document.querySelectorAll('.tab-content').forEach(tab => {
        tab.classList.remove('active');
    });
    document.querySelectorAll('.tab-button').forEach(btn => {
        btn.classList.remove('active');
    });

    // Show selected tab
    document.getElementById(`${tabName}-tab`).classList.add('active');
    const activeButton = document.querySelector(`[data-tab="${tabName}"]`);
    activeButton.classList.add('active');
    document.getElementById('page-title').textContent =
        (activeButton.querySelector('.tab-label') || activeButton).textContent;
    closeSidebar();
    if (tabName === 'analytics') { loadStats(); loadDropHistory(); loadPredictions(); initAnalyticsTab(); if (analyticsChart) analyticsChart.resize(); }
    if (tabName === 'inventory' || tabName === 'settings') {
        if (Object.keys(state.campaigns).length === 0) reloadCampaigns();
    }
    if (tabName === 'settings') {
        // Populate availableGames from already-loaded campaigns if socket event hasn't fired
        if (availableGames.size === 0 && Object.keys(state.campaigns).length > 0) {
            availableGames = new Set(Object.values(state.campaigns).map(c => c.game_name).filter(Boolean));
            renderGamesToWatch();
        }
        fetch(API_BASE + '/api/pair/status').then(r => r.json()).then(d => updateBotPairedUI(d.paired)).catch(() => {});
        loadPushConfig();
        loadAccounts();
        loadInstances();
    }
}

// Settings sub-navigation: one panel at a time, last one remembered per viewer.
const SETTINGS_PANEL_KEY = 'tdm_settings_panel';
function showSettingsPanel(name, { focus = false, scroll = true } = {}) {
    const buttons = [...document.querySelectorAll('.settings-nav-btn')];
    if (!buttons.some(b => b.dataset.panel === name)) name = 'games';
    buttons.forEach(b => {
        const on = b.dataset.panel === name;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        document.getElementById(b.getAttribute('aria-controls')).hidden = !on;
        if (on) {
            if (focus) b.focus();
            b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    });
    try { localStorage.setItem(SETTINGS_PANEL_KEY, name); } catch (e) { /* storage unavailable */ }
    setIntegrityPolling(name === 'system');
    if (name === 'games') refreshDailyWatchStatus();
    if (scroll) window.scrollTo(0, 0);
}

// Analytics sub-tabs: same pattern as Settings.
const ANALYTICS_PANEL_KEY = 'tdm_analytics_panel';
function showAnalyticsPanel(name, { focus = false } = {}) {
    const buttons = [...document.querySelectorAll('#analytics-nav .settings-nav-btn')];
    if (!buttons.some(b => b.dataset.panel === name)) name = 'drops';
    buttons.forEach(b => {
        const on = b.dataset.panel === name;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        document.getElementById(b.getAttribute('aria-controls')).hidden = !on;
        if (on) {
            if (focus) b.focus();
            b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    });
    try { localStorage.setItem(ANALYTICS_PANEL_KEY, name); } catch (e) { /* storage unavailable */ }
    // A chart created while its panel was hidden has no size yet.
    if (name === 'cp' && analyticsChart) analyticsChart.resize();
}

function initAnalyticsNav() {
    const nav = document.getElementById('analytics-nav');
    if (!nav) return;
    nav.addEventListener('click', e => {
        const b = e.target.closest('.settings-nav-btn');
        if (b) showAnalyticsPanel(b.dataset.panel);
    });
    nav.addEventListener('keydown', e => {
        const buttons = [...nav.querySelectorAll('.settings-nav-btn')];
        const i = buttons.findIndex(b => b.getAttribute('aria-selected') === 'true');
        let j = null;
        if (e.key === 'ArrowRight') j = (i + 1) % buttons.length;
        else if (e.key === 'ArrowLeft') j = (i - 1 + buttons.length) % buttons.length;
        else if (e.key === 'Home') j = 0;
        else if (e.key === 'End') j = buttons.length - 1;
        if (j === null) return;
        e.preventDefault();
        showAnalyticsPanel(buttons[j].dataset.panel, { focus: true });
    });
    let saved = null;
    try { saved = localStorage.getItem(ANALYTICS_PANEL_KEY); } catch (e) { /* storage unavailable */ }
    showAnalyticsPanel(saved || 'drops');
}

function initSettingsNav() {
    const nav = document.getElementById('settings-nav');
    if (!nav) return;
    nav.addEventListener('click', e => {
        const b = e.target.closest('.settings-nav-btn');
        if (b) showSettingsPanel(b.dataset.panel);
    });
    nav.addEventListener('keydown', e => {
        const buttons = [...nav.querySelectorAll('.settings-nav-btn')];
        const i = buttons.findIndex(b => b.dataset.panel === document.querySelector('.settings-nav-btn[aria-selected="true"]')?.dataset.panel);
        let j = null;
        if (e.key === 'ArrowRight') j = (i + 1) % buttons.length;
        else if (e.key === 'ArrowLeft') j = (i - 1 + buttons.length) % buttons.length;
        else if (e.key === 'Home') j = 0;
        else if (e.key === 'End') j = buttons.length - 1;
        if (j === null) return;
        e.preventDefault();
        showSettingsPanel(buttons[j].dataset.panel, { focus: true });
    });
    let saved = null;
    try { saved = localStorage.getItem(SETTINGS_PANEL_KEY); } catch (e) { /* storage unavailable */ }
    showSettingsPanel(saved || 'games', { scroll: false });
    // The sticky sub-nav sits below the top bar, whose height changes when it wraps on phones.
    const topbar = document.querySelector('.topbar');
    if (topbar) {
        const sync = () => document.documentElement.style.setProperty('--topbar-h', topbar.offsetHeight + 'px');
        new ResizeObserver(sync).observe(topbar);
        sync();
    }
}

// ==================== Event Listeners ====================

function instBase(inst) {
    // base_url ":8082" = same host the page was opened on (LAN / Tailscale / localhost), other port
    if (!inst.base_url) return '';
    return inst.base_url.startsWith(':') ? `${location.protocol}//${location.hostname}${inst.base_url}` : inst.base_url;
}

function switchAccount(inst) {
    // Manually-registered instances (arbitrary host/port, no reverse-proxy path
    // set up for them) are switched to by navigating straight to their own
    // origin instead of the /accN/ proxy path the pm2+nginx instances use.
    const num = typeof inst === 'object' ? inst.n : inst;
    if (num === ACC_NUM) return;
    if (typeof inst === 'object' && inst.base_url) {
        location.href = instBase(inst);
        return;
    }
    const url = new URL(location.href);
    if (num > 1) url.searchParams.set('acc', String(num));
    else url.searchParams.delete('acc');
    location.href = url.toString();
}

const _accLogins = {};

function applyUsernameVisibility() {
    const show = localStorage.getItem('show_twitch_usernames') !== 'false';
    const toggle = document.getElementById('show-twitch-usernames');
    if (toggle) toggle.checked = show;
    document.querySelectorAll('.acc-tab-btn[data-acc-n]').forEach(btn => {
        const n = parseInt(btn.dataset.accN, 10);
        const label = btn.dataset.accLabel || `Account ${n}`;
        btn.textContent = show && _accLogins[n] ? _accLogins[n] : label;
    });
}

function initAccountTabs() {
    loadInstanceTabs();
}

async function loadInstanceTabs() {
    const container = document.getElementById('account-tabs');
    if (!container) return;
    try {
        const resp = await fetch('/api/instances');
        const data = await resp.json();
        const instances = data.instances || [];
        container.innerHTML = '';
        instances.forEach(inst => {
            const btn = document.createElement('button');
            btn.className = 'acc-tab-btn' + (inst.n === ACC_NUM ? ' active-acc' : '');
            btn.dataset.accN = inst.n;
            btn.dataset.accLabel = inst.label;
            btn.textContent = inst.label;
            btn.title = inst.base_url ? inst.base_url : `Port ${inst.port}`;
            btn.onclick = () => switchAccount(inst);
            container.appendChild(btn);
            // fetch login name for this instance
            const apiPath = inst.base_url
                ? `${instBase(inst)}/api/instance`
                : (inst.n > 1 ? `/acc${inst.n}/api/instance` : '/api/instance');
            fetch(apiPath).then(r => r.json()).then(d => {
                if (d.login) _accLogins[inst.n] = d.login;
                applyUsernameVisibility();
            }).catch(() => {});
        });
        applyUsernameVisibility();
    } catch(e) {
        // fallback: render current instance button only
        const btn = document.createElement('button');
        btn.className = 'acc-tab-btn active-acc';
        btn.dataset.accN = String(ACC_NUM);
        btn.textContent = tr('gui.accounts_manager.account_fallback_label', 'Account {n}', { n: ACC_NUM });
        container.replaceChildren(btn);
    }
}

function syncChannelsPanelHeight() {
    const wanted = document.querySelector('.wanted-panel');
    const channels = document.querySelector('.channels-panel');
    if (!wanted || !channels) return;
    channels.style.maxHeight = wanted.offsetHeight + 'px';
}

const _wantedPanelObserver = new ResizeObserver(syncChannelsPanelHeight);
document.addEventListener('DOMContentLoaded', () => {
    const wp = document.querySelector('.wanted-panel');
    if (wp) _wantedPanelObserver.observe(wp);
    window.addEventListener('resize', syncChannelsPanelHeight);
});

document.addEventListener('DOMContentLoaded', () => {
    // Fetch and display version information
    fetchAndDisplayVersion();
    updateStats();
    // Stats widget otherwise only refreshes on specific socket events
    // (channel_points_update, initial_state w/ daily_points) — during idle
    // stretches with no such event it can sit stuck on a stale number
    // indefinitely. Poll it too so it self-heals.
    setInterval(updateStats, 60000);
    initAccountTabs();
    applyUsernameVisibility();
    document.getElementById("history-refresh-btn")?.addEventListener("click", loadDropHistory);
    document.getElementById("history-export-csv-btn")?.addEventListener("click", () => {
        window.open(API_BASE + "/api/drops-history/export.csv", "_blank");
    });
    document.getElementById("manage-accounts-btn")?.addEventListener("click", openAccountsManagerModal);

    const dropsTodayCard = document.getElementById("stat-drops-today-card");
    if (dropsTodayCard) {
        dropsTodayCard.addEventListener("click", showDropsTodayModal);
        dropsTodayCard.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                showDropsTodayModal();
            }
        });
    }

    // Sidebar drawer (tablet/phone)
    placeNav();
    PHONE_QUERY.addEventListener('change', placeNav);
    document.getElementById('sidebar-toggle').addEventListener('click', () => {
        if (document.body.classList.contains('sidebar-open')) closeSidebar(); else openSidebar();
    });
    document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeSidebar();
    });

    initSettingsNav();
    initAnalyticsNav();

    // Tab switching
    document.querySelectorAll('.tab-button').forEach(button => {
        button.addEventListener('click', () => {
            switchTab(button.dataset.tab);
        });
    });

    // Login form
    document.getElementById('login-helper-copy').addEventListener('click', copyLoginHelperCommand);

    // Settings - auto-save on change
    document.getElementById('dark-mode').addEventListener('change', (e) => {
        // Apply dark mode immediately for instant feedback
        if (e.target.checked) {
            document.body.classList.add('dark-mode');
        } else {
            document.body.classList.remove('dark-mode');
        }
        // Then save settings
        saveSettings();
    });
    document.getElementById('show-twitch-usernames')?.addEventListener('change', (e) => {
        localStorage.setItem('show_twitch_usernames', e.target.checked ? 'true' : 'false');
        applyUsernameVisibility();
    });
    document.getElementById('language').addEventListener('change', saveSettings);
    document.getElementById('connection-quality').addEventListener('change', saveSettings);
    document.getElementById('minimum-refresh-interval').addEventListener('change', saveSettings);
    // Proxy uses a manual "Set Proxy" button instead of auto-save
    document.getElementById('set-proxy-btn').addEventListener('click', () => {
        const proxyInput = document.getElementById('proxy-url');
        const newValue = proxyInput ? proxyInput.value : '';

        // Only save if changed
        if (newValue !== (state.settings.proxy || '')) {
            state.settings.proxy = newValue;
            saveSettings();
        }
    });
    document.getElementById('verify-proxy-btn').addEventListener('click', verifyProxy);
    document.getElementById('reload-btn').addEventListener('click', reloadCampaigns);


    // Games to watch management
    document.getElementById('select-all-btn').addEventListener('click', selectAllGames);
    document.getElementById('deselect-all-btn').addEventListener('click', deselectAllGames);
    document.getElementById('select-linked-btn')?.addEventListener('click', selectLinkedGames);
    document.getElementById('select-badge-emote-btn')?.addEventListener('click', selectBadgeEmoteGames);
    document.getElementById('add-game-btn').addEventListener('click', addGameFromSearch);
    document.getElementById('games-filter').addEventListener('input', renderGamesToWatch);
    document.getElementById('sort-by-end-date-btn')?.addEventListener('click', sortGamesByEndDate);
    document.getElementById('auto-prioritize-toggle')?.addEventListener('change', function() {
        state.settings.auto_prioritize = this.checked;
        saveSettings();
        if (this.checked) sortGamesByEndDate();
    });
    document.getElementById('auto-add-linked-toggle')?.addEventListener('change', function() {
        state.settings.auto_add_linked = this.checked;
        saveSettings();
        if (this.checked) autoAddLinkedGames();
    });
    const sortSel = document.getElementById('inventory-sort');
    if (sortSel) {
        sortSel.value = state.settings.inventory_sort || 'default';
        sortSel.addEventListener('change', () => { state.settings.inventory_sort = sortSel.value; saveSettings(); renderInventory(); });
    }
    document.getElementById('tab-counter-toggle')?.addEventListener('change', function() {
        state.settings.tab_counter_enabled = this.checked;
        saveSettings();
        refreshTitleBadge();
    });

    // Inventory filters
    document.getElementById('filter-active').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-linked')?.addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-not-linked').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-upcoming').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-expired').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-finished').addEventListener('change', onInventoryFilterChange);
    // Benefit type filters
    document.getElementById('filter-benefit-item').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-benefit-badge').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-benefit-emote').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-benefit-other').addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-sub-drops')?.addEventListener('change', onInventoryFilterChange);
    document.getElementById('filter-ignored')?.addEventListener('change', onInventoryFilterChange);
    document.getElementById('clear-filters-btn').addEventListener('click', clearInventoryFilters);
    initInventoryFilterPopover();

    // Mobile Help "Contents" sheet: close it once a topic link is tapped so
    // it doesn't stay open covering the article after jumping to a section.
    document.querySelectorAll('.tabs-subnav-link').forEach((link) => {
        link.addEventListener('click', () => {
            const toggle = document.getElementById('help-subnav-toggle');
            if (toggle) toggle.checked = false;
            closeSidebar();
        });
    });
    document.getElementById('allow-unknown-link')?.addEventListener('change', (e) => {
        state.settings.allow_unknown_link = e.target.checked;
        renderGamesToWatch();
        saveSettings();
    });
    document.getElementById('prefer-small-streamers')?.addEventListener('change', (e) => {
        state.settings.prefer_small_streamers = e.target.checked;
        saveSettings();
    });
    document.getElementById('inventory-list-view')?.addEventListener('change', (e) => {
        state.settings.inventory_list_view = e.target.checked;
        applyInventoryViewMode(e.target.checked);
        saveSettings();
    });

    // Mining benefit settings
    document.getElementById('mining-benefit-item').addEventListener('change', saveSettings);
    document.getElementById('mining-benefit-badge').addEventListener('change', saveSettings);
    document.getElementById('mining-benefit-emote').addEventListener('change', saveSettings);
    document.getElementById('mining-benefit-unknown').addEventListener('change', saveSettings);
    document.getElementById('discord-webhook-drops')?.addEventListener('blur', saveSettings);
    document.getElementById('drop-blacklist-input')?.addEventListener('change', saveSettings);
    document.getElementById('discord-webhook-points')?.addEventListener('blur', saveSettings);
    document.getElementById('discord-webhook-health')?.addEventListener('blur', saveSettings);
    document.getElementById('claim-channel-points')?.addEventListener('change', saveSettings);

    document.getElementById('push-enabled-toggle')?.addEventListener('change', async function() {
        if (this.checked && 'Notification' in window) {
            if (Notification.permission === 'denied') {
                this.checked = false;
                alert(tr('gui.settings.push_blocked', 'Browser notifications are blocked. Please allow them in your browser settings (click the lock icon in the address bar) and reload the page.'));
                return;
            }
            if (Notification.permission !== 'granted') {
                const result = await Notification.requestPermission();
                if (result !== 'granted') {
                    this.checked = false;
                    return;
                }
            }
        }
        savePushConfig();
    });
    document.getElementById('push-sound-toggle')?.addEventListener('change', savePushConfig);
    document.getElementById('campaign-alerts-toggle')?.addEventListener('change', savePushConfig);

    document.getElementById('cp-tab-refresh-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('cp-tab-refresh-btn');
        if (btn) btn.textContent = tr('gui.common.loading_btn', '↻ Loading...');
        const logins = Object.keys(state.sessionPoints);
        await Promise.all(logins.map(async login => {
            try {
                const resp = await fetch(API_BASE + `/api/channel-points/${login}`);
                const data = await resp.json();
                if (data.balance !== undefined) {
                    if (!state.sessionPoints[login]) state.sessionPoints[login] = { balance: 0, claimed: 0 };
                    state.sessionPoints[login].balance = data.balance;
                }
            } catch(e) {}
        }));
        renderChannelPointsTab();
        renderPointsTracker();
        if (btn) btn.textContent = tr('gui.analytics.refresh', '↻ Refresh');
    });
    document.getElementById("qc-check-drops-btn")?.addEventListener("click", async () => {
        const btn = document.getElementById("qc-check-drops-btn");
        if (btn) { btn.disabled = true; btn.style.opacity = "0.6"; }
        try {
            await fetch(API_BASE + "/api/reload", { method: "POST" });
        } catch (e) { addConsoleLine("Error: " + e.message); }
        setTimeout(() => { if (btn) { btn.disabled = false; btn.style.opacity = ""; } }, 3000);
    });

    document.getElementById("manual-mode-badge")?.addEventListener("click", exitManualMode);

    document.getElementById("qc-skip-btn")?.addEventListener("click", async () => {
        const btn = document.getElementById("qc-skip-btn");
        if (btn) { btn.style.opacity = "0.5"; btn.style.pointerEvents = "none"; }
        try {
            const r = await fetch(API_BASE + "/api/skip-game", { method: "POST" });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                alert(d.detail || `Skip failed (${r.status})`);
            }
        } catch (e) {
            alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
        } finally {
            setTimeout(() => { if (btn) { btn.style.opacity = ""; btn.style.pointerEvents = ""; } }, 2000);
        }
    });

    document.getElementById('idle-channel-add-btn')?.addEventListener('click', () => {
        const input = document.getElementById('idle-channel-input');
        const val = input.value.trim().toLowerCase();
        if (!val) return;
        const channels = state.settings.idle_channels || [];
        if (!channels.includes(val)) {
            channels.push(val);
            renderIdleChannels([...channels]);
            saveSettings();
        }
        input.value = '';
    });
    document.getElementById('idle-channel-input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('idle-channel-add-btn').click();
    });

    document.getElementById('blacklisted-drop-id-add-btn')?.addEventListener('click', () => {
        const input = document.getElementById('blacklisted-drop-id-input');
        const val = input.value.trim();
        if (!val) return;
        const ids = state.settings.blacklisted_drop_ids || [];
        if (!ids.includes(val)) {
            ids.push(val);
            renderBlacklistedDropIds([...ids]);
            saveSettingsPatch({ blacklisted_drop_ids: state.settings.blacklisted_drop_ids });
        }
        input.value = '';
    });
    document.getElementById('blacklisted-drop-id-input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('blacklisted-drop-id-add-btn').click();
    });

    document.getElementById('blacklisted-game-add-btn')?.addEventListener('click', () => {
        const input = document.getElementById('blacklisted-game-input');
        addGameToBlacklist(input.value);
        input.value = '';
    });
    document.getElementById('blacklisted-game-input')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('blacklisted-game-add-btn').click();
    });

    // Suggestions: local campaign games (optional) merged with any Twitch category, searched server-side.
    function setupGameSuggest({ inputId, dropdownId, addBtnId, existing, onAdd, local }) {
        const input = document.getElementById(inputId);
        const dropdown = document.getElementById(dropdownId);
        if (!input || !dropdown) return;
        let index = -1;
        let remote = [];
        let timer = null;
        let seq = 0;

        const close = () => { dropdown.style.display = 'none'; index = -1; };
        const add = (val) => {
            if (!val) return;
            onAdd(val);
            input.value = '';
            remote = [];
            close();
        };
        const render = () => {
            const term = input.value.trim().toLowerCase();
            const have = new Set(existing().map(g => g.toLowerCase()));
            const localMatches = !local ? [] : Array.from(availableGames)
                .filter(g => g.toLowerCase().includes(term))
                .sort((a, b) => a.toLowerCase().startsWith(term) ? -1 : b.toLowerCase().startsWith(term) ? 1 : a.localeCompare(b))
                .slice(0, 15);
            const seen = new Set();
            const matches = [...localMatches, ...remote].filter(g => {
                const k = g.toLowerCase();
                if (have.has(k) || seen.has(k)) return false;
                seen.add(k);
                return true;
            });
            dropdown.replaceChildren();
            if (!term || !matches.length) {
                dropdown.style.display = 'none';
                return;
            }
            matches.forEach((g, idx) => {
                const item = document.createElement('div');
                item.className = 'dropdown-item' + (idx === index ? ' focused' : '');
                item.dataset.gameName = g;
                item.textContent = g;
                item.addEventListener('mousedown', (e) => { e.preventDefault(); add(g); });
                dropdown.appendChild(item);
            });
            dropdown.style.display = 'block';
        };
        const search = () => {
            clearTimeout(timer);
            const term = input.value.trim();
            if (term.length < 2) { remote = []; return; }
            timer = setTimeout(async () => {
                const mine = ++seq;
                try {
                    const r = await fetch(API_BASE + '/api/games/search?q=' + encodeURIComponent(term));
                    const data = await r.json();
                    if (mine !== seq) return;
                    remote = Array.isArray(data.games) ? data.games : [];
                } catch (e) {
                    remote = [];
                }
                if (document.activeElement === input) render();
            }, 250);
        };

        input.addEventListener('input', () => { index = -1; search(); render(); });
        input.addEventListener('focus', render);
        input.addEventListener('blur', () => setTimeout(close, 150));
        input.addEventListener('keydown', (e) => {
            const items = dropdown.querySelectorAll('.dropdown-item');
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                index = Math.min(index + 1, items.length - 1);
                render();
                dropdown.querySelector('.dropdown-item.focused')?.scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                index = Math.max(index - 1, 0);
                render();
                dropdown.querySelector('.dropdown-item.focused')?.scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter') {
                e.preventDefault();
                add(index >= 0 && items[index] ? items[index].dataset.gameName : input.value.trim());
            } else if (e.key === 'Escape') {
                close();
            }
        });
        document.getElementById(addBtnId)?.addEventListener('click', () => add(input.value.trim()));
    }

    setupGameSuggest({
        inputId: 'preferred-game-input',
        dropdownId: 'preferred-game-dropdown',
        addBtnId: 'preferred-game-add-btn',
        existing: () => state.settings.preferred_games || [],
        local: true,
        onAdd: (val) => {
            const games = state.settings.preferred_games || [];
            if (!games.map(g => g.toLowerCase()).includes(val.toLowerCase())) {
                games.push(val);
                renderPreferredGames([...games]);
                saveSettings();
            }
        },
    });

    setupGameSuggest({
        inputId: 'daily-watch-game-input',
        dropdownId: 'daily-watch-game-dropdown',
        addBtnId: 'daily-watch-add-btn',
        existing: () => state.settings.daily_watch_games || [],
        onAdd: (val) => {
            const games = state.settings.daily_watch_games || [];
            if (!games.map(g => g.toLowerCase()).includes(val.toLowerCase())) {
                games.push(val);
                renderDailyWatch([...games]);
                saveSettings();
            }
        },
    });

    document.getElementById('daily-watch-minutes')?.addEventListener('change', (e) => {
        e.target.value = Math.max(1, Math.min(240, parseInt(e.target.value, 10) || 60));
        saveSettings();
    });

    // Inventory game search dropdown
    const gameSearchInput = document.getElementById('inventory-game-search');
    gameSearchInput.addEventListener('focus', () => {
        showGameDropdown();
    });
    gameSearchInput.addEventListener('input', (e) => {
        renderGameDropdown(e.target.value);
    });
    gameSearchInput.addEventListener('keydown', handleGameSearchKeydown);

    // Click outside to close dropdown
    document.addEventListener('click', (e) => {
        const container = document.querySelector('.game-dropdown-container');
        if (container && !container.contains(e.target) && gameDropdownVisible) {
            closeGameDropdown();
        }
    });

    // System tab buttons
    document.getElementById('system-reload-btn')?.addEventListener('click', async () => {
        const status = document.getElementById('system-twitch-status');
        try {
            await fetch(API_BASE + '/api/reload', { method: 'POST' });
            if (status) { status.textContent = tr('gui.system.reload_ok', 'Campaigns reload triggered.'); status.className = 'system-status success'; }
        } catch (e) {
            if (status) { status.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); status.className = 'system-status error'; }
        }
    });

    document.getElementById('system-restart-btn')?.addEventListener('click', async () => {
        const status = document.getElementById('system-status');
        if (!confirm(tr('gui.system.restart_confirm', 'Restart the miner? PM2 will restart it automatically.'))) return;
        try {
            await fetch(API_BASE + '/api/restart', { method: 'POST' });
            if (status) { status.textContent = tr('gui.system.restart_ok', 'Miner restarting via PM2...'); status.className = 'system-status success'; }
        } catch (e) {
            if (status) { status.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); status.className = 'system-status error'; }
        }
    });

    document.getElementById('system-logout-btn')?.addEventListener('click', () => {
        window.location.href = '/__auth_logout';
    });

    document.getElementById('system-twitch-logout-btn')?.addEventListener('click', async () => {
        const t = state.translations;
        const sys = t.gui?.system || {};
        const status = document.getElementById('system-status');
        if (!confirm(sys.twitch_logout_confirm || 'Log out of Twitch? The miner will restart and ask you to log in again.')) return;
        try {
            await fetch(API_BASE + '/api/auth/logout-twitch', { method: 'POST' });
            if (status) {
                status.textContent = sys.twitch_logout_ok || 'Twitch session cleared — restarting for a fresh login...';
                status.className = 'system-status success';
            }
        } catch (e) {
            if (status) { status.textContent = tr('gui.common.error', 'Error: {error}', { error: e.message }); status.className = 'system-status error'; }
        }
    });

    document.getElementById('download-logs-btn')?.addEventListener('click', () => {
        window.open(API_BASE + '/api/logs/download', '_blank');
    });

    document.getElementById('export-data-btn')?.addEventListener('click', () => {
        window.open(API_BASE + '/api/data/export', '_blank');
    });
    const importFile = document.getElementById('import-data-file');
    document.getElementById('import-data-btn')?.addEventListener('click', () => importFile?.click());
    importFile?.addEventListener('change', async () => {
        const file = importFile.files[0];
        importFile.value = '';
        if (!file) return;
        const result = document.getElementById('backup-result');
        const show = (text, cls) => { if (result) { result.textContent = text; result.className = 'system-status ' + cls; } };
        if (!confirm(tr('gui.system.backup_confirm', 'Importing replaces your current accounts and settings with the backup and restarts the miner. Your current files are kept in an import-backup folder. Continue?'))) return;
        const body = new FormData();
        body.append('file', file);
        try {
            const r = await fetch(API_BASE + '/api/data/import', { method: 'POST', body });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) { show(d.detail || ('HTTP ' + r.status), 'error'); return; }
            show(tr('gui.system.backup_done', 'Imported, restarting...'), 'success');
            setTimeout(() => location.reload(), 8000);
        } catch (e) {
            show(tr('gui.common.error', 'Error: {error}', { error: e.message }), 'error');
        }
    });

    document.getElementById('dump-diagnostics-btn')?.addEventListener('click', dumpDiagnostics);

    initAutostartCard();
    initIntegrityCard();

    document.getElementById('qc-switch-btn')?.addEventListener('click', async () => {
        try {
            const r = await fetch(API_BASE + '/api/idle-watch/switch', { method: 'POST' });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                alert(d.detail || 'Switch failed');
            }
        } catch (e) {
            alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
        }
    });

    document.getElementById('qc-idle-btn')?.addEventListener('click', async () => {
        try {
            const r = await fetch(API_BASE + '/api/idle-watch/switch', { method: 'POST' });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                alert(d.detail || 'No idle channels online');
            }
        } catch (e) {
            alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
        }
    });

    // Fetch and populate available languages
    fetchAndPopulateLanguages();

    // Fetch and apply translations for the current language
    fetchAndApplyTranslations();

    document.getElementById('spawn-instance-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('spawn-instance-btn');
        const statusEl = document.getElementById('instances-status');
        btn.disabled = true;
        const res = await fetch('/api/instances/spawn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (statusEl) {
            statusEl.style.display = 'block';
            if (res.ok) {
                statusEl.textContent = tr('gui.system.instance_spawn_starting', 'Starting… log in with the other account in the new window');
            } else {
                const err = await res.json().catch(() => ({}));
                statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: err.detail || tr('gui.common.failed', 'Failed') });
            }
        }
        setTimeout(() => { loadInstanceTabs(); loadInstances(); btn.disabled = false; }, 5000);
    });

    document.getElementById('add-instance-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('add-instance-btn');
        const statusEl = document.getElementById('instances-status');
        if (btn) btn.disabled = true;
        if (statusEl) { statusEl.textContent = tr('gui.system.instance_creating', 'Creating new instance... (this may take ~10s)'); statusEl.style.display = 'block'; }
        const res = await fetch('/api/instances', { method: 'POST' });
        if (res.ok) {
            if (statusEl) { statusEl.textContent = tr('gui.system.instance_created', 'Instance created! Reloading...'); }
            setTimeout(() => { loadInstanceTabs(); loadInstances(); if (statusEl) statusEl.style.display = 'none'; }, 3000);
        } else {
            const err = await res.json().catch(() => ({}));
            if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: err.detail || tr('gui.system.instance_create_failed', 'Failed to create instance') }); statusEl.style.display = 'block'; }
        }
        if (btn) btn.disabled = false;
    });

    document.getElementById('register-instance-btn')?.addEventListener('click', async () => {
        const hostEl = document.getElementById('reg-instance-host');
        const portEl = document.getElementById('reg-instance-port');
        const labelEl = document.getElementById('reg-instance-label');
        const btn = document.getElementById('register-instance-btn');
        const statusEl = document.getElementById('instances-status');
        const host = hostEl?.value.trim() || 'localhost';
        const port = parseInt(portEl?.value, 10);
        if (!port || port < 1 || port > 65535) {
            if (statusEl) { statusEl.textContent = tr('gui.system.invalid_port', 'Enter a valid port.'); statusEl.style.display = 'block'; }
            return;
        }
        if (btn) btn.disabled = true;
        const res = await fetch('/api/instances/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host, port, label: labelEl?.value.trim() || null }),
        });
        if (res.ok) {
            if (portEl) portEl.value = '';
            if (labelEl) labelEl.value = '';
            if (statusEl) { statusEl.textContent = tr('gui.system.instance_registered', 'Instance registered! Reloading...'); statusEl.style.display = 'block'; }
            setTimeout(() => { loadInstanceTabs(); loadInstances(); if (statusEl) statusEl.style.display = 'none'; }, 1000);
        } else {
            const err = await res.json().catch(() => ({}));
            if (statusEl) { statusEl.textContent = tr('gui.common.error', 'Error: {error}', { error: err.detail || tr('gui.system.instance_register_failed', 'Failed to register instance') }); statusEl.style.display = 'block'; }
        }
        if (btn) btn.disabled = false;
    });


    document.getElementById('add-account-btn')?.addEventListener('click', async () => {
        const labelInput = document.getElementById('new-account-label');
        const statusEl = document.getElementById('accounts-status');
        const label = labelInput?.value.trim();
        if (!label) { alert(tr('gui.system.enter_label', 'Enter a label first.')); return; }
        try {
            const r = await fetch(API_BASE + '/api/accounts/add', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({label}) });
            if (!r.ok) { const d = await r.json().catch(() => ({})); alert(d.detail || 'Error'); return; }
            if (labelInput) labelInput.value = '';
            if (statusEl) { statusEl.textContent = tr('gui.system.account_added', 'Account "{label}" added, miner restarting for login...', { label }); statusEl.style.display = 'block'; statusEl.style.color = '#1DA980'; }
            setTimeout(loadAccounts, 1500);
        } catch (e) {
            alert(tr('gui.common.error', 'Error: {error}', { error: e.message }));
        }
    });

    // Load accounts when Settings tab is opened (system section now part of settings)
    document.querySelectorAll('.tab-button').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.dataset.tab === 'settings') { loadAccounts(); loadInstances(); }
        });
    });
});


// ==================== Wanted Items Rendering ====================

// Store last known tree for reorder/remove operations
let _wantedTree = [];

// Reward artwork + progress for one wanted drop. Rows carry data-drop-id so
// updateWantedProgress() can refresh them in place (no re-render, so drag and
// focus are left alone).
function buildWantedDropRow(drop) {
    const benefits = (drop.benefits || []).map(b => (typeof b === 'string' ? { name: b } : b));
    const art = benefits.find(b => b.image_url);
    const dropName = (drop.name || '').trim().toLowerCase();
    const extraBenefits = benefits.filter(b => (b.name || '').trim().toLowerCase() !== dropName);

    const row = makeElement('div', { class: 'wq-drop' });
    if (drop.id) row.dataset.dropId = drop.id;
    if (art) {
        const img = document.createElement('img');
        img.className = 'wq-drop-art';
        img.draggable = false;
        img.src = art.image_url;
        img.alt = art.name || drop.name || '';
        img.loading = 'lazy';
        row.appendChild(img);
    }
    const body = makeElement('div', { class: 'wq-drop-body' });
    body.appendChild(makeElement('span', { class: 'wq-drop-name' }, drop.name));
    if (extraBenefits.length) {
        const chips = makeElement('div', { class: 'wq-drop-benefits' });
        extraBenefits.forEach(b => chips.appendChild(makeElement('span', { class: 'wq-benefit' }, b.name)));
        body.appendChild(chips);
    }
    if ((drop.required_minutes || 0) > 0) {
        const bar = makeElement('div', { class: 'wq-drop-bar' });
        bar.appendChild(makeElement('div', { class: 'wq-drop-bar-fill' }));
        body.appendChild(bar);
        body.appendChild(makeElement('span', { class: 'wq-drop-minutes' }));
    }
    row.appendChild(body);
    refreshWantedDropRow(row, drop);
    return row;
}

function refreshWantedDropRow(row, drop) {
    const required = drop.required_minutes || 0;
    const fill = row.querySelector('.wq-drop-bar-fill');
    const label = row.querySelector('.wq-drop-minutes');
    if (!fill || !label || required <= 0) return;
    const current = Math.min(required, getEffectiveMinutes(drop));
    const pct = Math.round((current / required) * 100);
    fill.style.width = pct + '%';
    label.textContent = tr('gui.wanted.minutes_progress', '{current}/{required} min ({pct}%)', { current, required, pct });
}

function updateWantedProgress(dropId, currentMinutes) {
    if (!dropId) return;
    let drop = null;
    for (const g of _wantedTree) {
        for (const c of g.campaigns) {
            drop = c.drops.find(d => d.id === dropId);
            if (drop) break;
        }
        if (drop) break;
    }
    if (!drop) return;
    if (currentMinutes !== undefined) drop.current_minutes = currentMinutes;
    const container = document.getElementById('wanted-items-list');
    if (!container) return;
    container.querySelectorAll('.wq-drop').forEach(row => {
        if (row.dataset.dropId === dropId) refreshWantedDropRow(row, drop);
    });
}

let _pendingWantedTree = null;

function renderWantedItems(tree) {
    const container = document.getElementById('wanted-items-list');
    if (!container) return;
    // A server push mid-drag would rebuild the rows under the cursor; apply it on drop.
    if (container.querySelector('.dragging')) { _pendingWantedTree = tree || []; return; }
    _pendingWantedTree = null;
    _wantedTree = tree || [];
    // Keep rows the user expanded open across re-renders (first row opens by default on first render only).
    const hadRows = container.querySelector('.wq-row') !== null;
    const expanded = new Set(
        Array.from(container.querySelectorAll('.wq-row'))
            .filter(r => r.querySelector('.wq-body')?.style.display !== 'none')
            .map(r => r.dataset.game)
    );
    container.innerHTML = '';

    if (!tree || tree.length === 0) {
        const emptyMsg = state.translations.gui?.wanted?.none || 'No wanted drops queued...';
        container.replaceChildren(makeElement('p', { class: 'empty-message-small' }, emptyMsg));
        return;
    }

    tree.forEach((gameGroup, index) => {
        const totalDrops = gameGroup.campaigns.reduce((n, c) => n + c.drops.length, 0);
        let iconUrl = gameGroup.game_icon
            ? gameGroup.game_icon.replace('{width}', '30').replace('{height}', '40')
            : null;

        const row = document.createElement('div');
        row.className = 'wq-row sortable-item';
        row.draggable = true;
        row.dataset.game = gameGroup.game_name;

        if (gameGroup.game_icon) {
            const coverUrl = gameGroup.game_icon.replace('{width}', '120').replace('{height}', '160');
            row.style.setProperty('--wq-cover', `url('${coverUrl}')`);
            row.classList.add('has-cover');
        }

        // Drag handle
        const handle = makeElement('span', { class: 'wq-drag-handle drag-handle' }, '⠿');

        // Priority badge
        const badge = makeElement('span', { class: 'wq-badge' }, `#${index + 1}`);

        // Icon
        const iconEl = iconUrl ? makeImageElement(iconUrl, gameGroup.game_name, 'wq-icon') : makeElement('span', { class: 'wq-icon-placeholder' }, '🎮');

        // Name (+ a campaign-name preview shown only while collapsed, so the
        // row still communicates something on wide desktop rows instead of
        // leaving the space next to the name empty)
        const nameEl = makeElement('span', { class: 'wq-name' }, gameGroup.game_name);
        const campaignPreview = gameGroup.campaigns.map(c => c.name).join(' • ');
        const subtitleEl = makeElement('span', { class: 'wq-subtitle' }, campaignPreview);
        const nameColEl = makeElement('div', { class: 'wq-name-col' }, '', el => {
            el.appendChild(nameEl);
            if (campaignPreview) el.appendChild(subtitleEl);
        });
        if (gameGroup.fallback) {
            nameEl.appendChild(makeElement('span', { class: 'wq-tag-fallback' }, tr('gui.wanted.fallback', 'Fallback')));
        }

        // Drop count
        const countEl = makeElement('span', { class: 'wq-count' }, `${totalDrops} drop${totalDrops !== 1 ? 's' : ''}`);

        // Toggle
        const toggleEl = makeElement('span', { class: 'wq-toggle' }, '▾');

        // Up/Down move buttons (mobile-friendly)
        const moveUpEl = makeElement('button', { class: 'wq-move', title: tr('gui.common.move_up', 'Move up') }, '↑');
        const moveDownEl = makeElement('button', { class: 'wq-move', title: tr('gui.common.move_down', 'Move down') }, '↓');
        if (index === 0) moveUpEl.disabled = true;
        if (index === tree.length - 1) moveDownEl.disabled = true;

        const moveGame = (dir) => {
            const games = state.settings.games_to_watch || [];
            const idx = games.indexOf(gameGroup.game_name);
            if (idx < 0) return;
            const swapIdx = idx + dir;
            if (swapIdx < 0 || swapIdx >= games.length) return;
            const nameA = games[idx], nameB = games[swapIdx];
            [games[idx], games[swapIdx]] = [games[swapIdx], games[idx]];
            state.settings.games_to_watch = [...games];
            saveSettings();
            renderGamesToWatch();
            // Re-sort and re-render the wanted queue immediately
            if (_wantedTree && _wantedTree.length > 0) {
                const order = state.settings.games_to_watch;
                // Games outside the list (preferred, fallback) keep their place after it.
                const rank = g => { const i = order.indexOf(g.game_name); return i < 0 ? Infinity : i; };
                _wantedTree.sort((a, b) => rank(a) - rank(b) || 0);
                renderWantedItems([..._wantedTree]);
            }
        };
        moveUpEl.addEventListener('click', (e) => { e.stopPropagation(); moveGame(-1); });
        moveDownEl.addEventListener('click', (e) => { e.stopPropagation(); moveGame(1); });

        // Remove button
        const removeEl = makeElement('button', { class: 'wq-remove', title: 'Remove from watch list' }, '×');
        removeEl.addEventListener('click', (e) => {
            e.stopPropagation();
            const games = state.settings.games_to_watch || [];
            state.settings.games_to_watch = games.filter(g => g !== gameGroup.game_name);
            saveSettings();
            renderGamesToWatch();
        });

        // Fallback games aren't on the watch list, so there is nothing to move or remove.
        if (gameGroup.fallback) row.draggable = false;
        const headerParts = gameGroup.fallback
            ? [iconEl, badge, nameColEl, countEl, toggleEl]
            : [handle, badge, iconEl, nameColEl, countEl, moveUpEl, moveDownEl, toggleEl, removeEl];

        // Header row click → toggle expand
        const headerEl = makeElement('div', { class: 'wq-header' }, '', el => {
            headerParts.forEach(c => el.appendChild(c));
        });

        // Expanded content
        const bodyEl = makeElement('div', { class: 'wq-body' }, '');
        gameGroup.campaigns.forEach(campaign => {
            const campEl = makeElement('div', { class: 'wq-campaign' }, '', el => {
                el.appendChild(makeElement('span', { class: 'wq-campaign-link' }, campaign.name));
                campaign.drops.forEach(drop => {
                    const dropEl = buildWantedDropRow(drop);
                    dropEl.addEventListener('click', (e) => { e.stopPropagation(); showRewardModal(drop); });
                    el.appendChild(dropEl);
                });
            });
            bodyEl.appendChild(campEl);
        });

        // Collapse by default unless first item
        const startOpen = hadRows ? expanded.has(gameGroup.game_name) : index === 0;
        if (!startOpen) {
            bodyEl.style.display = 'none';
            toggleEl.textContent = '▸';
        } else {
            subtitleEl.style.display = 'none';
        }

        headerEl.addEventListener('click', (e) => {
            if (e.target === removeEl || e.target === handle) return;
            const open = bodyEl.style.display !== 'none';
            bodyEl.style.display = open ? 'none' : '';
            subtitleEl.style.display = open ? '' : 'none';
            toggleEl.textContent = open ? '▸' : '▾';
        });

        row.appendChild(headerEl);
        row.appendChild(bodyEl);

        // Drag handlers
        row.addEventListener('dragstart', handleDragStart);
        row.addEventListener('dragover', handleDragOver);
        row.addEventListener('dragend', handleWantedDragEnd);

        container.appendChild(row);
    });
}

function showCampaignDropsModal(campaignId, onlyRemaining) {
    const cm = state.translations?.gui?.campaign_modal || {};
    const campaign = campaignId && state.campaigns
        ? Object.values(state.campaigns).find(c => c.id === campaignId)
        : null;
    if (!campaign) return;

    document.getElementById('campaign-drops-modal')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'campaign-drops-modal';
    overlay.className = 'wq-modal-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

    const modal = document.createElement('div');
    modal.className = 'wq-modal cdm-modal';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'wq-modal-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => overlay.remove());
    modal.appendChild(closeBtn);

    const title = document.createElement('div');
    title.className = 'wq-modal-title';
    title.textContent = `${campaign.name}`;
    modal.appendChild(title);

    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:.78rem;color:var(--text-secondary);margin:-10px 0 14px';
    sub.textContent = `${campaign.game_name} · ${onlyRemaining ? (cm.subtitle_remaining || 'Remaining drops') : (cm.subtitle_all || 'All drops')}`;
    modal.appendChild(sub);

    // Mirrors DropsCampaign.finished (campaign.py) / autoCleanWantedQueue: a drop
    // counts as done if claimed, sub-gated (Twitch never lets required_subs > 0
    // claim through without a real sub), or already hit 100% locally. Without this,
    // sub-gated and locally-earned-but-unconfirmed drops kept showing up here forever.
    const drops = onlyRemaining
        ? (campaign.drops || []).filter(d => !d.is_claimed
            && (d.required_subs || 0) <= 0
            && getEffectiveMinutes(d) < (d.required_minutes || 0))
        : (campaign.drops || []);

    if (drops.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'text-align:center;color:var(--text-secondary);padding:20px 0;font-size:.88rem';
        empty.textContent = onlyRemaining ? (cm.empty_remaining || '✓ All drops claimed!') : (cm.empty_all || 'No drops in this campaign.');
        modal.appendChild(empty);
    } else {
        const list = document.createElement('div');
        list.className = 'wq-modal-benefits';
        drops.forEach(drop => {
            const item = document.createElement('div');
            item.className = 'wq-modal-benefit cdm-drop-item';

            const header = document.createElement('div');
            header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px;margin-bottom:4px';

            const dropName = document.createElement('span');
            dropName.style.cssText = 'font-size:.88rem;font-weight:600;color:var(--text-primary)';
            dropName.textContent = drop.name;
            header.appendChild(dropName);

            const effectiveMinutes = getEffectiveMinutes(drop);
            const locallyEarned = !drop.is_claimed && drop.required_minutes > 0
                && effectiveMinutes >= drop.required_minutes;

            const badge = document.createElement('span');
            badge.style.cssText = 'font-size:.72rem;padding:2px 7px;border-radius:20px;white-space:nowrap;flex-shrink:0';
            if (drop.is_claimed) {
                badge.style.background = 'rgba(52,231,184,0.18)';
                badge.style.color = '#1DA980';
                badge.textContent = cm.badge_claimed || '✓ Claimed';
            } else if (drop.claim_blocked) {
                badge.style.background = 'rgba(255,159,28,0.2)';
                badge.style.color = '#C86A00';
                badge.style.cursor = 'pointer';
                badge.textContent = cm.badge_claim_manual || '⚠ Claim manually';
                badge.title = cm.badge_claim_manual_title || 'Twitch requires an integrity check for this drop — claim it yourself in your Twitch drops inventory';
                badge.addEventListener('click', () => window.open('https://www.twitch.tv/drops/inventory', '_blank', 'noopener'));
            } else if (locallyEarned) {
                badge.style.background = 'rgba(52,231,184,0.14)';
                badge.style.color = '#1DA980';
                badge.textContent = cm.badge_earned || '✓ Earned';
                badge.title = cm.badge_earned_title || 'Watch time completed — waiting for Twitch to confirm';
            } else if (drop.can_claim) {
                badge.style.background = 'rgba(255,203,97,0.18)';
                badge.style.color = '#C8850A';
                badge.textContent = cm.badge_claim_now || '⚡ Claim now';
            } else if ((drop.required_subs || 0) > 0) {
                badge.style.background = 'rgba(160,160,180,0.18)';
                badge.style.color = 'var(--ink-dim)';
                badge.textContent = cm.badge_sub_only || '🔒 Sub only';
                badge.title = tr('gui.inventory.sub_only_title', "Needs a channel subscription — can't be earned by watching");
            } else {
                const pct = drop.required_minutes > 0 ? Math.round((effectiveMinutes / drop.required_minutes) * 100) : 0;
                const minsLeft = Math.max(0, drop.required_minutes - effectiveMinutes);
                badge.style.background = 'rgba(191,148,255,0.18)';
                badge.style.color = '#A970FF';
                badge.textContent = (cm.badge_percent_left || '{pct}% · {mins}min left').replace('{pct}', pct).replace('{mins}', minsLeft);
            }
            header.appendChild(badge);
            item.appendChild(header);

            if (!drop.is_claimed && !locallyEarned && !drop.claim_blocked && drop.required_minutes > 0) {
                const pct = Math.min(100, (effectiveMinutes / drop.required_minutes) * 100);
                const bar = document.createElement('div');
                bar.style.cssText = 'width:100%;height:3px;background:var(--bg-secondary);border-radius:2px;overflow:hidden;margin-bottom:6px';
                const fill = document.createElement('div');
                fill.style.cssText = `height:100%;width:${pct}%;background:#A970FF;border-radius:2px`;
                bar.appendChild(fill);
                item.appendChild(bar);
            }

            if (drop.benefits && drop.benefits.length > 0) {
                const bRow = document.createElement('div');
                bRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
                drop.benefits.forEach(b => {
                    const bItem = document.createElement('div');
                    bItem.style.cssText = 'display:flex;align-items:center;gap:6px';
                    if (b.image_url) {
                        const img = document.createElement('img');
                        img.src = b.image_url; img.alt = b.name;
                        img.style.cssText = 'width:40px;height:40px;border-radius:6px;object-fit:cover;flex-shrink:0';
                        bItem.appendChild(img);
                    }
                    const bName = document.createElement('span');
                    bName.style.cssText = 'font-size:.78rem;color:var(--text-secondary)';
                    bName.textContent = b.name;
                    bItem.appendChild(bName);
                    bRow.appendChild(bItem);
                });
                item.appendChild(bRow);
            }

            if (Number.isInteger(drop.reward_grants)) {
                const grants = makeElement('div', { class: 'drop-reward-grants' },
                    tr('gui.inventory.reward_grants', 'Times earned: {count}').replace('{count}', String(drop.reward_grants)));
                grants.style.cssText = 'font-size:.78rem;color:var(--text-secondary);margin-top:6px';
                item.appendChild(grants);
            }

            list.appendChild(item);
        });
        modal.appendChild(list);
    }

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
}

async function showDropsTodayModal() {
    const dt = state.translations?.gui?.drops_today || {};
    document.getElementById('drops-today-modal')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'drops-today-modal';
    overlay.className = 'wq-modal-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDropsTodayModal(); });

    const modal = document.createElement('div');
    modal.className = 'wq-modal cdm-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', dt.aria_label || 'Drops claimed today');

    const closeBtn = document.createElement('button');
    closeBtn.className = 'wq-modal-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', dt.close_aria || 'Close');
    closeBtn.addEventListener('click', () => closeDropsTodayModal());
    modal.appendChild(closeBtn);

    const title = document.createElement('div');
    title.className = 'wq-modal-title';
    title.textContent = dt.title || 'Drops Claimed Today';
    modal.appendChild(title);

    const loading = document.createElement('div');
    loading.style.cssText = 'text-align:center;color:var(--ink-dim);padding:20px 0;font-size:.88rem';
    loading.textContent = dt.loading || 'Loading…';
    modal.appendChild(loading);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', _dropsTodayModalEscHandler);
    closeBtn.focus();

    let todayDrops = [];
    try {
        const resp = await fetch(API_BASE + '/api/drops-history');
        const drops = await resp.json();
        const today = new Date().toDateString();
        todayDrops = (drops || []).filter(d => new Date(d.timestamp).toDateString() === today);
    } catch (e) {
        loading.textContent = dt.load_failed || 'Failed to load drops.';
        return;
    }

    loading.remove();

    if (todayDrops.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'text-align:center;color:var(--ink-dim);padding:20px 0;font-size:.88rem';
        empty.textContent = dt.empty || 'No drops claimed today yet.';
        modal.appendChild(empty);
        return;
    }

    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:.78rem;color:var(--ink-dim);margin:-10px 0 14px';
    sub.textContent = (dt.subtitle || '{count} claimed today · most recent first').replace('{count}', todayDrops.length);
    modal.appendChild(sub);

    const list = document.createElement('div');
    list.className = 'wq-modal-benefits';
    // Backend already stores newest-first, but sort defensively in case that
    // ordering assumption ever changes upstream.
    todayDrops
        .slice()
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .forEach(drop => {
            const item = document.createElement('div');
            item.className = 'wq-modal-benefit';

            if (drop.image_url) {
                const img = document.createElement('img');
                img.src = drop.image_url;
                img.alt = drop.reward || drop.drop || '';
                img.onerror = () => { img.style.display = 'none'; };
                item.appendChild(img);
            }

            const body = document.createElement('div');
            body.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0;flex:1';

            const nameRow = document.createElement('div');
            nameRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';

            const nameEl = document.createElement('span');
            nameEl.className = 'wq-modal-benefit-name';
            nameEl.style.cssText = 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
            nameEl.textContent = drop.drop || drop.reward || 'Drop';
            nameRow.appendChild(nameEl);

            const timeEl = document.createElement('span');
            timeEl.style.cssText = 'font-size:.72rem;color:var(--ink-dim);white-space:nowrap;flex-shrink:0;font-variant-numeric:tabular-nums;';
            const ts = new Date(drop.timestamp);
            timeEl.textContent = isNaN(ts) ? '' : ts.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
            nameRow.appendChild(timeEl);

            body.appendChild(nameRow);

            const metaEl = document.createElement('div');
            metaEl.style.cssText = 'font-size:.76rem;color:var(--ink-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
            metaEl.textContent = [drop.game, drop.reward].filter(Boolean).join(' · ');
            body.appendChild(metaEl);

            item.appendChild(body);
            list.appendChild(item);
        });
    modal.appendChild(list);
}

function closeDropsTodayModal() {
    document.getElementById('drops-today-modal')?.remove();
    document.removeEventListener('keydown', _dropsTodayModalEscHandler);
}

function _dropsTodayModalEscHandler(e) {
    if (e.key === 'Escape') closeDropsTodayModal();
}

// ==================== Manage Accounts (fleet view + bulk settings) ====================

// Teardown for the body-anchored values-suggestion dropdown (see
// _renderBulkSettingsPanel) — it lives outside the modal's own DOM subtree,
// so closing the modal doesn't clean it up automatically.
let _accountsManagerDropdownCleanup = null;

function openAccountsManagerModal() {
    const am = state.translations?.gui?.accounts_manager || {};
    document.getElementById('accounts-manager-modal')?.remove();
    _accountsManagerDropdownCleanup?.();
    _accountsManagerDropdownCleanup = null;
    const overlay = document.createElement('div');
    overlay.id = 'accounts-manager-modal';
    overlay.className = 'wq-modal-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAccountsManagerModal(); });

    const modal = document.createElement('div');
    modal.className = 'wq-modal cdm-modal';
    modal.style.cssText = 'max-width:920px;max-height:85vh;overflow-y:auto;width:100%';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', am.aria_label || 'Manage Accounts');

    const closeBtn = document.createElement('button');
    closeBtn.className = 'wq-modal-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', am.close_aria || 'Close');
    closeBtn.addEventListener('click', () => closeAccountsManagerModal());
    modal.appendChild(closeBtn);

    const title = document.createElement('div');
    title.className = 'wq-modal-title';
    title.textContent = am.title || 'Manage Accounts';
    modal.appendChild(title);

    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:.78rem;color:var(--ink-dim);margin:-10px 0 16px';
    sub.textContent = am.subtitle || 'Fleet status and bulk settings across every registered account.';
    modal.appendChild(sub);

    const statusHeading = document.createElement('h3');
    statusHeading.style.cssText = 'font-size:.9rem;margin:0 0 8px;color:var(--ink);font-family:var(--font-display)';
    statusHeading.textContent = am.fleet_status_heading || 'Fleet Status';
    modal.appendChild(statusHeading);

    const statusWrap = document.createElement('div');
    statusWrap.style.cssText = 'overflow-x:auto;margin-bottom:22px';
    const loading = document.createElement('div');
    loading.style.cssText = 'text-align:center;color:var(--ink-dim);padding:16px 0;font-size:.85rem';
    loading.textContent = am.loading_fleet || 'Loading fleet status…';
    statusWrap.appendChild(loading);
    modal.appendChild(statusWrap);

    const selectorHeading = document.createElement('h3');
    selectorHeading.style.cssText = 'font-size:.9rem;margin:0 0 8px;color:var(--ink);font-family:var(--font-display)';
    selectorHeading.textContent = am.select_accounts_heading || 'Select Accounts';
    modal.appendChild(selectorHeading);

    const selectorWrap = document.createElement('div');
    selectorWrap.style.marginBottom = '16px';
    modal.appendChild(selectorWrap);

    const actionsHeading = document.createElement('h3');
    actionsHeading.style.cssText = 'font-size:.9rem;margin:0 0 8px;color:var(--ink);font-family:var(--font-display)';
    actionsHeading.textContent = am.bulk_actions_heading || 'Bulk Actions';
    modal.appendChild(actionsHeading);

    const actionsWrap = document.createElement('div');
    modal.appendChild(actionsWrap);

    const bulkHeading = document.createElement('h3');
    bulkHeading.style.cssText = 'font-size:.9rem;margin:22px 0 8px;color:var(--ink);font-family:var(--font-display)';
    bulkHeading.textContent = am.bulk_settings_heading || 'Bulk Settings';
    modal.appendChild(bulkHeading);

    const bulkWrap = document.createElement('div');
    modal.appendChild(bulkWrap);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', _accountsManagerEscHandler);
    closeBtn.focus();

    _loadAccountsOverview(statusWrap, selectorWrap, actionsWrap, bulkWrap);
}

function closeAccountsManagerModal() {
    document.getElementById('accounts-manager-modal')?.remove();
    document.removeEventListener('keydown', _accountsManagerEscHandler);
    _accountsManagerDropdownCleanup?.();
    _accountsManagerDropdownCleanup = null;
}

function _accountsManagerEscHandler(e) {
    if (e.key === 'Escape') closeAccountsManagerModal();
}

async function _loadAccountsOverview(statusWrap, selectorWrap, actionsWrap, bulkWrap) {
    let data;
    try {
        const resp = await fetch(API_BASE + '/api/accounts/overview');
        data = await resp.json();
    } catch (e) {
        statusWrap.textContent = '';
        const err = document.createElement('div');
        err.style.cssText = 'color:#FF6B81;font-size:.85rem;padding:8px 0';
        err.textContent = state.translations?.gui?.accounts_manager?.load_failed || 'Failed to load fleet status.';
        statusWrap.appendChild(err);
        return;
    }
    const accounts = data.accounts || [];
    _renderFleetStatusTable(statusWrap, accounts);
    const { checkboxes } = _renderAccountSelector(selectorWrap, accounts);
    _renderBulkActionsPanel(actionsWrap, accounts, checkboxes, statusWrap);
    _renderBulkSettingsPanel(bulkWrap, accounts, data.bulk_editable_fields || {}, checkboxes);
}

async function _refreshFleetStatusTable(statusWrap) {
    try {
        const resp = await fetch(API_BASE + '/api/accounts/overview');
        const data = await resp.json();
        _renderFleetStatusTable(statusWrap, data.accounts || []);
    } catch (e) {
        // Leave the existing table in place if the refresh itself fails.
    }
}

// Shared "which accounts" checkbox picker — both Bulk Actions and Bulk
// Settings read from the same checkbox elements so selection state stays
// in sync between the two panels instead of each keeping its own copy.
function _renderAccountSelector(container, accounts) {
    const am = state.translations?.gui?.accounts_manager || {};
    container.textContent = '';

    if (accounts.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:var(--ink-dim);font-size:.85rem;padding:8px 0';
        empty.textContent = am.no_accounts_registered || 'No accounts registered.';
        container.appendChild(empty);
        return { checkboxes: [] };
    }

    const selectAllLabel = document.createElement('label');
    selectAllLabel.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:.82rem;color:var(--ink-dim);font-weight:600;margin-bottom:8px;cursor:pointer;width:fit-content';
    const selectAllCb = document.createElement('input');
    selectAllCb.type = 'checkbox';
    selectAllCb.checked = true;
    selectAllLabel.appendChild(selectAllCb);
    selectAllLabel.appendChild(document.createTextNode(am.select_all_accounts || 'Select all accounts'));
    container.appendChild(selectAllLabel);

    const checkboxRow = document.createElement('div');
    checkboxRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
    const checkboxes = [];
    accounts.forEach(acc => {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:.85rem;color:var(--ink);background:var(--panel-raised);border:1px solid var(--seam);border-radius:var(--r-sm);padding:6px 10px;cursor:pointer';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.accN = acc.n;
        cb.checked = true;
        checkboxes.push(cb);
        label.appendChild(cb);
        label.appendChild(document.createTextNode(acc.label));
        checkboxRow.appendChild(label);
    });
    container.appendChild(checkboxRow);

    selectAllCb.addEventListener('change', () => {
        checkboxes.forEach(cb => { cb.checked = selectAllCb.checked; });
    });
    checkboxes.forEach(cb => cb.addEventListener('change', () => {
        selectAllCb.checked = checkboxes.every(c => c.checked);
    }));

    return { checkboxes, selectAllCb };
}

function _renderBulkActionsPanel(container, accounts, checkboxes, statusWrap) {
    const am = state.translations?.gui?.accounts_manager || {};
    container.textContent = '';

    if (accounts.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:var(--ink-dim);font-size:.85rem;padding:8px 0';
        empty.textContent = am.no_accounts_for_actions || 'No accounts available for bulk actions.';
        container.appendChild(empty);
        return;
    }

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px';

    const startBtn = document.createElement('button');
    startBtn.className = 'btn-primary';
    startBtn.style.cssText = 'width:auto;padding:8px 18px;font-size:.85rem';
    startBtn.textContent = am.start_idle_btn || 'Start Idle-Watch (Followed)';
    btnRow.appendChild(startBtn);

    const dropMiningBtn = document.createElement('button');
    dropMiningBtn.className = 'btn-primary';
    dropMiningBtn.style.cssText = 'width:auto;padding:8px 18px;font-size:.85rem;background:var(--signal);border-color:var(--signal)';
    dropMiningBtn.textContent = am.start_drop_mining_btn || 'Start Drop Mining (Selected)';
    btnRow.appendChild(dropMiningBtn);

    const pauseBtn = document.createElement('button');
    pauseBtn.className = 'btn-danger';
    pauseBtn.style.cssText = 'width:auto;padding:8px 18px;font-size:.85rem';
    pauseBtn.textContent = am.pause_all_btn || 'Pause / Stop All Selected';
    btnRow.appendChild(pauseBtn);

    container.appendChild(btnRow);

    const resultsWrap = document.createElement('div');
    resultsWrap.style.cssText = 'margin-top:4px;display:flex;flex-direction:column;gap:4px';
    container.appendChild(resultsWrap);

    async function runBulkAction(action, btn) {
        const targets = checkboxes.filter(cb => cb.checked).map(cb => parseInt(cb.dataset.accN, 10));
        resultsWrap.textContent = '';
        if (targets.length === 0) {
            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:.82rem;color:#FF6B81';
            msg.textContent = am.select_one_account || 'Select at least one account.';
            resultsWrap.appendChild(msg);
            return;
        }
        startBtn.disabled = true;
        dropMiningBtn.disabled = true;
        pauseBtn.disabled = true;
        const originalLabel = btn.textContent;
        btn.textContent = action === 'pause' ? (am.pausing || 'Pausing…') : (am.starting || 'Starting…');
        try {
            const resp = await fetch(API_BASE + '/api/accounts/bulk-action', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ targets, action }),
            });
            const data = await resp.json();
            const byN = {};
            accounts.forEach(acc => { byN[acc.n] = acc.label; });
            const fallbackLabel = n => (am.account_fallback_label || 'Account {n}').replace('{n}', n);
            (data.results || []).forEach(r => {
                const row = document.createElement('div');
                row.style.cssText = 'font-size:.82rem;display:flex;gap:6px;align-items:center';
                const icon = document.createElement('span');
                icon.textContent = r.success ? '✓' : '✗';
                icon.style.color = r.success ? '#1DA980' : '#FF6B81';
                row.appendChild(icon);
                const text = document.createElement('span');
                text.style.color = 'var(--ink)';
                const label = byN[r.n] || fallbackLabel(r.n);
                if (r.success && action === 'start') {
                    text.textContent = (am.result_idle_watching || '{label}: idle-watching {channel}').replace('{label}', label).replace('{channel}', r.channel || '(next available channel)');
                } else if (r.success && action === 'drop_mining') {
                    text.textContent = (am.result_searching_drops || '{label}: searching for drops').replace('{label}', label);
                } else if (r.success) {
                    text.textContent = (am.result_paused || '{label}: paused').replace('{label}', label);
                } else {
                    text.textContent = (am.result_failed || '{label}: {error}').replace('{label}', label).replace('{error}', r.error || 'failed');
                }
                row.appendChild(text);
                resultsWrap.appendChild(row);
            });
        } catch (e) {
            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:.82rem;color:#FF6B81';
            msg.textContent = (am.request_failed || 'Request failed: {error}').replace('{error}', e.message);
            resultsWrap.appendChild(msg);
        } finally {
            startBtn.disabled = false;
            dropMiningBtn.disabled = false;
            pauseBtn.disabled = false;
            btn.textContent = originalLabel;
            // Reflect the new state in the Fleet Status table right away
            // instead of leaving it showing stale pre-action data.
            if (statusWrap) _refreshFleetStatusTable(statusWrap);
        }
    }

    startBtn.addEventListener('click', () => runBulkAction('start', startBtn));
    dropMiningBtn.addEventListener('click', () => runBulkAction('drop_mining', dropMiningBtn));
    pauseBtn.addEventListener('click', () => runBulkAction('pause', pauseBtn));
}

function _renderFleetStatusTable(container, accounts) {
    const am = state.translations?.gui?.accounts_manager || {};
    container.textContent = '';
    if (accounts.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:var(--ink-dim);font-size:.85rem;padding:8px 0';
        empty.textContent = am.no_accounts_registered || 'No accounts registered.';
        container.appendChild(empty);
        return;
    }
    const table = document.createElement('table');
    table.className = 'help-table';
    table.style.minWidth = '620px';

    const thead = document.createElement('thead');
    const hrow = document.createElement('tr');
    [
        am.table_account || 'Account',
        am.table_status || 'Status',
        am.table_watching || 'Watching',
        am.table_drops_today || 'Drops Today',
        am.table_last_active || 'Last Active',
    ].forEach(label => {
        const th = document.createElement('th');
        th.textContent = label;
        hrow.appendChild(th);
    });
    thead.appendChild(hrow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    accounts.forEach(acc => {
        const tr = document.createElement('tr');

        const tdName = document.createElement('td');
        tdName.style.fontWeight = '600';
        tdName.textContent = acc.login ? `${acc.label} (${acc.login})` : acc.label;
        tr.appendChild(tdName);

        const tdStatus = document.createElement('td');
        if (acc.error) {
            tdStatus.style.color = '#FF6B81';
            tdStatus.textContent = acc.error;
        } else if (!acc.reachable) {
            tdStatus.style.color = 'var(--ink-dim)';
            tdStatus.textContent = am.status_unreachable || 'Unreachable';
        } else if (acc.paused) {
            tdStatus.textContent = am.status_paused || '⏸ Paused';
        } else {
            tdStatus.textContent = acc.status_text || '—';
        }
        tr.appendChild(tdStatus);

        const tdWatching = document.createElement('td');
        if (acc.watching && (acc.watching.channel || acc.watching.game)) {
            tdWatching.textContent = [acc.watching.channel, acc.watching.game].filter(Boolean).join(' · ');
        } else {
            tdWatching.style.color = 'var(--ink-dim)';
            tdWatching.textContent = '—';
        }
        tr.appendChild(tdWatching);

        const tdDrops = document.createElement('td');
        tdDrops.textContent = acc.drops_today != null ? String(acc.drops_today) : '—';
        tr.appendChild(tdDrops);

        const tdLast = document.createElement('td');
        if (acc.last_active) {
            const d = new Date(acc.last_active);
            tdLast.textContent = isNaN(d) ? acc.last_active : d.toLocaleString();
        } else {
            tdLast.style.color = 'var(--ink-dim)';
            tdLast.textContent = '—';
        }
        tr.appendChild(tdLast);

        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.appendChild(table);
}

function _renderBulkSettingsPanel(container, accounts, fieldOptions, checkboxes) {
    const am = state.translations?.gui?.accounts_manager || {};
    container.textContent = '';

    if (Object.keys(fieldOptions).length === 0 || accounts.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'color:var(--ink-dim);font-size:.85rem;padding:8px 0';
        empty.textContent = am.no_accounts_for_settings || 'No accounts available for bulk settings.';
        container.appendChild(empty);
        return;
    }

    const formRow = document.createElement('div');
    formRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px';

    // fieldOptions labels come from the backend (_BULK_EDITABLE_FIELDS in
    // src/web/app.py) and are always plain English there — override with the
    // translated label for known field keys, falling back to the backend
    // text for any future field the backend adds before this map catches up.
    const fieldLabelOverrides = {
        games_to_watch: am.field_games_to_watch,
        auto_add_excluded_games: am.field_blacklisted_games,
    };
    const fieldSelect = document.createElement('select');
    fieldSelect.className = 'settings-select';
    fieldSelect.style.flex = '1 1 220px';
    Object.entries(fieldOptions).forEach(([key, labelText]) => {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = fieldLabelOverrides[key] || labelText;
        fieldSelect.appendChild(opt);
    });
    formRow.appendChild(fieldSelect);

    const modeSelect = document.createElement('select');
    modeSelect.className = 'settings-select';
    modeSelect.style.flex = '1 1 180px';
    [['add', am.mode_add || 'Add to existing list'], ['remove', am.mode_remove || 'Remove from list'], ['replace', am.mode_replace || 'Replace entire list']].forEach(([val, text]) => {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        modeSelect.appendChild(opt);
    });
    formRow.appendChild(modeSelect);
    container.appendChild(formRow);

    const valuesWrap = document.createElement('div');
    valuesWrap.style.cssText = 'position:relative;margin-bottom:10px';

    const valuesInput = document.createElement('input');
    valuesInput.type = 'text';
    valuesInput.autocomplete = 'off';
    valuesInput.placeholder = am.values_placeholder || 'Game names, comma-separated — start typing for suggestions';
    valuesInput.style.cssText = 'width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid var(--seam);border-radius:var(--r-sm);background:var(--panel-raised);color:var(--ink);font-size:.88rem;outline:none';
    valuesWrap.appendChild(valuesInput);
    container.appendChild(valuesWrap);

    // The suggestion dropdown is appended to <body> and positioned with
    // `position:fixed`, computed from the input's own bounding box, instead
    // of living inside the modal. The modal scrolls its own content
    // (max-height + overflow-y:auto) — content that visually overflows a
    // scrolling ancestor still gets folded into that ancestor's scrollable
    // area even when absolutely positioned, so the suggestions were pushing
    // the modal's own scrollbar down instead of floating over everything.
    // Anchoring to the viewport instead sidesteps that clipping entirely.
    document.getElementById('accounts-manager-values-dropdown')?.remove();
    const valuesDropdown = document.createElement('div');
    valuesDropdown.id = 'accounts-manager-values-dropdown';
    valuesDropdown.className = 'game-dropdown-list';
    valuesDropdown.style.position = 'fixed';
    valuesDropdown.style.zIndex = '10001';
    document.body.appendChild(valuesDropdown);

    function _positionValuesDropdown() {
        const rect = valuesInput.getBoundingClientRect();
        valuesDropdown.style.left = `${Math.max(8, rect.left)}px`;
        valuesDropdown.style.top = `${rect.bottom + 4}px`;
        valuesDropdown.style.width = `${Math.min(rect.width, window.innerWidth - 16)}px`;
    }

    function _onValuesViewportChange() {
        if (valuesDropdown.style.display === 'block') _positionValuesDropdown();
    }
    window.addEventListener('resize', _onValuesViewportChange);
    // capture:true so this also fires for scrolling *inside* the modal
    // (the modal itself is the scroll container, not window) as well as the
    // page.
    window.addEventListener('scroll', _onValuesViewportChange, true);
    _accountsManagerDropdownCleanup = () => {
        window.removeEventListener('resize', _onValuesViewportChange);
        window.removeEventListener('scroll', _onValuesViewportChange, true);
        valuesDropdown.remove();
    };

    // Suggestions are drawn from `availableGames` — the same set (built from
    // real, currently-known drop campaigns) already used by the Settings
    // tab's own game pickers, not a hardcoded or guessed list. Comma-
    // separated multi-entry is preserved: matching/applying a suggestion
    // only touches the segment currently being typed (text after the last
    // comma); earlier entries in the field are left alone.
    let valuesDropdownIndex = -1;

    function _valuesCurrentSegment() {
        const parts = valuesInput.value.split(',');
        return parts[parts.length - 1].trim();
    }

    function _valuesKnownGames() {
        if (availableGames.size === 0 && Object.keys(state.campaigns || {}).length > 0) {
            availableGames = new Set(Object.values(state.campaigns).map(c => c.game_name).filter(Boolean));
        }
        return availableGames;
    }

    function _applyValuesSuggestion(name) {
        const enteredParts = valuesInput.value.split(',').slice(0, -1).map(p => p.trim()).filter(Boolean);
        enteredParts.push(name);
        valuesInput.value = enteredParts.join(', ') + ', ';
        _closeValuesDropdown();
        valuesInput.focus();
    }

    function _renderValuesDropdown() {
        const term = _valuesCurrentSegment().toLowerCase();
        if (!term) { _closeValuesDropdown(); return; }
        const alreadyEntered = new Set(
            valuesInput.value.split(',').slice(0, -1).map(v => v.trim().toLowerCase()).filter(Boolean)
        );
        const matches = Array.from(_valuesKnownGames())
            .filter(g => g.toLowerCase().includes(term) && !alreadyEntered.has(g.toLowerCase()))
            .sort((a, b) => {
                const aStarts = a.toLowerCase().startsWith(term);
                const bStarts = b.toLowerCase().startsWith(term);
                if (aStarts !== bStarts) return aStarts ? -1 : 1;
                return a.localeCompare(b);
            })
            .slice(0, 15);
        valuesDropdown.replaceChildren();
        if (matches.length === 0) {
            valuesDropdown.style.display = 'none';
            return;
        }
        matches.forEach((g, idx) => {
            const item = document.createElement('div');
            item.className = 'dropdown-item' + (idx === valuesDropdownIndex ? ' focused' : '');
            item.textContent = g;
            item.addEventListener('mousedown', (e) => { e.preventDefault(); _applyValuesSuggestion(g); });
            valuesDropdown.appendChild(item);
        });
        valuesDropdown.style.display = 'block';
        _positionValuesDropdown();
    }

    function _closeValuesDropdown() {
        valuesDropdown.style.display = 'none';
        valuesDropdownIndex = -1;
    }

    valuesInput.addEventListener('input', () => {
        valuesDropdownIndex = -1;
        _renderValuesDropdown();
    });
    valuesInput.addEventListener('focus', () => {
        if (_valuesCurrentSegment()) _renderValuesDropdown();
    });
    valuesInput.addEventListener('blur', () => setTimeout(_closeValuesDropdown, 150));
    valuesInput.addEventListener('keydown', (e) => {
        const items = valuesDropdown.querySelectorAll('.dropdown-item');
        if (e.key === 'ArrowDown' && items.length) {
            e.preventDefault();
            valuesDropdownIndex = Math.min(valuesDropdownIndex + 1, items.length - 1);
            _renderValuesDropdown();
            valuesDropdown.querySelector('.dropdown-item.focused')?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp' && items.length) {
            e.preventDefault();
            valuesDropdownIndex = Math.max(valuesDropdownIndex - 1, 0);
            _renderValuesDropdown();
            valuesDropdown.querySelector('.dropdown-item.focused')?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter' && valuesDropdownIndex >= 0 && items[valuesDropdownIndex]) {
            e.preventDefault();
            _applyValuesSuggestion(items[valuesDropdownIndex].textContent);
        } else if (e.key === 'Escape' && valuesDropdown.style.display === 'block') {
            // Only swallow Escape when the suggestion dropdown is actually
            // open, so it closes just the dropdown first. Otherwise let it
            // bubble up to the modal's own Escape handler as normal.
            e.stopPropagation();
            _closeValuesDropdown();
        }
    });

    const applyBtn = document.createElement('button');
    applyBtn.className = 'btn-primary';
    applyBtn.style.cssText = 'width:auto;padding:8px 18px;font-size:.85rem';
    applyBtn.textContent = am.apply_btn || 'Apply to Selected Accounts';
    container.appendChild(applyBtn);

    const resultsWrap = document.createElement('div');
    resultsWrap.style.cssText = 'margin-top:12px;display:flex;flex-direction:column;gap:4px';
    container.appendChild(resultsWrap);

    applyBtn.addEventListener('click', async () => {
        const targets = checkboxes.filter(cb => cb.checked).map(cb => parseInt(cb.dataset.accN, 10));
        const values = valuesInput.value.split(',').map(v => v.trim()).filter(Boolean);
        resultsWrap.textContent = '';
        if (targets.length === 0) {
            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:.82rem;color:#FF6B81';
            msg.textContent = am.select_one_account || 'Select at least one account.';
            resultsWrap.appendChild(msg);
            return;
        }
        if (values.length === 0 && modeSelect.value !== 'replace') {
            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:.82rem;color:#FF6B81';
            msg.textContent = am.enter_one_value || 'Enter at least one value.';
            resultsWrap.appendChild(msg);
            return;
        }
        if (modeSelect.value === 'replace'
            && !confirm((am.confirm_replace || 'Replace the entire list on {count} account(s)? This overwrites their current list.').replace('{count}', targets.length))) {
            return;
        }
        applyBtn.disabled = true;
        const originalLabel = applyBtn.textContent;
        applyBtn.textContent = am.applying || 'Applying…';
        try {
            const resp = await fetch(API_BASE + '/api/accounts/bulk-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    targets,
                    field: fieldSelect.value,
                    values,
                    mode: modeSelect.value,
                }),
            });
            const data = await resp.json();
            const byN = {};
            accounts.forEach(acc => { byN[acc.n] = acc.label; });
            const fallbackLabel = n => (am.account_fallback_label || 'Account {n}').replace('{n}', n);
            (data.results || []).forEach(r => {
                const row = document.createElement('div');
                row.style.cssText = 'font-size:.82rem;display:flex;gap:6px;align-items:center';
                const icon = document.createElement('span');
                icon.textContent = r.success ? '✓' : '✗';
                icon.style.color = r.success ? '#1DA980' : '#FF6B81';
                row.appendChild(icon);
                const text = document.createElement('span');
                text.style.color = 'var(--ink)';
                const label = byN[r.n] || fallbackLabel(r.n);
                text.textContent = r.success
                    ? (am.result_updated || '{label}: updated ({count} entries)').replace('{label}', label).replace('{count}', r.count)
                    : (am.result_failed || '{label}: {error}').replace('{label}', label).replace('{error}', r.error || 'failed');
                row.appendChild(text);
                resultsWrap.appendChild(row);
            });
        } catch (e) {
            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:.82rem;color:#FF6B81';
            msg.textContent = (am.request_failed || 'Request failed: {error}').replace('{error}', e.message);
            resultsWrap.appendChild(msg);
        } finally {
            applyBtn.disabled = false;
            applyBtn.textContent = originalLabel;
        }
    });
}

function renderInlineMarkdown(line, container) {
    // Parse **bold** and `code` using DOM nodes only — no innerHTML
    const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https:\/\/[^)\s]+\))/g);
    parts.forEach(part => {
        const link = part.match(/^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/);
        if (link) {
            const a = document.createElement('a');
            a.href = link[2];
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.style.color = 'var(--twitch-purple,#A970FF)';
            a.textContent = link[1];
            container.appendChild(a);
        } else if (/^\*\*(.+)\*\*$/.test(part)) {
            const s = document.createElement('strong');
            s.style.color = '#fff';
            s.textContent = part.slice(2, -2);
            container.appendChild(s);
        } else if (/^`([^`]+)`$/.test(part)) {
            const c = document.createElement('code');
            c.style.cssText = 'background:#0B0D12;padding:1px 5px;border-radius:4px;font-size:.8rem;';
            c.textContent = part.slice(1, -1);
            container.appendChild(c);
        } else {
            container.appendChild(document.createTextNode(part));
        }
    });
}

function renderMarkdown(md) {
    const div = document.createElement('div');
    div.style.cssText = 'font-size:.85rem;color:#ECEEF3;line-height:1.6;';
    // Replace fenced code blocks with a placeholder line
    const lines = md.replace(/```[\s\S]*?```/g, '`…`').split('\n');
    lines.forEach(line => {
        const el = document.createElement('div');
        if (/^### /.test(line)) {
            const s = document.createElement('strong');
            s.style.cssText = 'color:#fff;font-size:.9rem;';
            s.textContent = line.slice(4);
            el.style.marginTop = '10px';
            el.appendChild(s);
        } else if (/^## /.test(line)) {
            const s = document.createElement('strong');
            s.style.cssText = 'color:var(--twitch-purple,#A970FF);font-size:.95rem;';
            s.textContent = line.slice(3);
            el.style.marginTop = '12px';
            el.appendChild(s);
        } else if (/^# /.test(line)) {
            const s = document.createElement('strong');
            s.style.cssText = 'color:#fff;font-size:1rem;';
            s.textContent = line.slice(2);
            el.appendChild(s);
        } else if (line.trim() === '') {
            el.style.height = '4px';
        } else if (/^\s*[-*] /.test(line)) {
            el.style.cssText = 'position:relative;padding-left:16px;margin:3px 0;';
            const dot = document.createElement('span');
            dot.textContent = '•';
            dot.style.cssText = 'position:absolute;left:2px;color:var(--twitch-purple,#A970FF);';
            el.appendChild(dot);
            renderInlineMarkdown(line.replace(/^\s*[-*] /, ''), el);
        } else {
            renderInlineMarkdown(line, el);
        }
        div.appendChild(el);
    });
    return div;
}

// Packaged app: the server downloads, verifies and swaps itself in, then restarts. Poll until it
// reports an error, or until a fresh process (state idle again) answers: then reload the page.
function pollDesktopUpdate(pre, um, installBtn, cancelBtn) {
    let sawStarted = false;
    pre.textContent = um.downloading || 'Downloading the update...';
    const timer = setInterval(async () => {
        try {
            const st = await (await fetch(API_BASE + '/api/update/status')).json();
            if (st.state === 'error') {
                clearInterval(timer);
                pre.textContent = st.error;
                installBtn.style.display = 'none';
                cancelBtn.textContent = um.close || 'Close';
                cancelBtn.disabled = false;
            } else if (st.state === 'downloading') {
                sawStarted = true;
            } else if (st.state === 'installing') {
                sawStarted = true;
                pre.textContent = um.installing || 'Installing, the app restarts...';
            } else if (st.state === 'idle' && sawStarted) {
                clearInterval(timer);
                location.reload();
            }
        } catch (_) {
            if (sawStarted) pre.textContent = um.installing || 'Installing, the app restarts...';
        }
    }, 1500);
}

// Footer version → changelog of the running version (latest release if this one isn't published yet)
async function showChangelog() {
    const ver = (document.getElementById('current-version')?.textContent || '').trim().replace(/^v/, '');
    const um = state.translations?.gui?.update_modal || {};
    const repo = 'https://api.github.com/repos/SimpliAj/twitchdropsminer/releases';
    let rel = null;
    try {
        let r = await fetch(`${repo}/tags/v${encodeURIComponent(ver)}`);
        if (!r.ok) r = await fetch(`${repo}/latest`);
        if (r.ok) rel = await r.json();
    } catch (_) {}
    const text = rel?.body || tr('gui.footer.changelog_error', 'Could not load the changelog. See https://github.com/SimpliAj/twitchdropsminer/releases');
    const pre = showUpdateModal(text, true, null);
    const box = document.getElementById('update-log-modal')?.firstElementChild;
    if (box) {
        box.firstElementChild.textContent = rel
            ? `📋 ${rel.tag_name}${rel.tag_name !== 'v' + ver ? ' ' + tr('gui.footer.changelog_latest', '(latest release)') : ''}`
            : '📋 Changelog';
        const buttons = box.querySelectorAll('button');
        if (buttons.length >= 2) {
            buttons[buttons.length - 1].remove();  // no install button: this only shows the notes
            buttons[0].textContent = um.close || 'Close';
        }
    }
    return pre;
}

function showUpdateModal(text, withInstallBtn, latestVersion, installType) {
    const um = state.translations?.gui?.update_modal || {};
    document.getElementById('update-log-modal')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'update-log-modal';
    overlay.className = 'wq-modal-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.75);z-index:9999;display:flex;align-items:center;justify-content:center;overflow-y:auto;padding:24px;';
    const box = document.createElement('div');
    box.style.cssText = 'background:var(--card-bg,#1B2029);border:1px solid var(--border-color,#262B38);border-radius:12px;padding:24px;max-width:680px;width:100%;margin:auto;display:flex;flex-direction:column;max-height:calc(100vh - 48px);box-sizing:border-box;';
    const title = document.createElement('div');
    title.textContent = um.title || '🔄 Update Available';
    title.style.cssText = 'font-size:1.1rem;font-weight:700;color:var(--twitch-purple,#A970FF);margin-bottom:12px;';
    const pre = document.createElement('div');
    pre.style.cssText = 'background:#0B0D12;padding:14px 16px;border-radius:8px;margin:0;overflow-y:auto;min-height:0;flex:1;';
    if (withInstallBtn) {
        pre.appendChild(renderMarkdown(text));
        if (latestVersion) title.textContent = (um.title_version || '🔄 Update to v{version}').replace('{version}', latestVersion);
    } else {
        pre.style.fontFamily = 'monospace';
        pre.style.fontSize = '.8rem';
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.color = '#ECEEF3';
        pre.textContent = text;
    }
    box.append(title, pre);
    if (withInstallBtn) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:10px;margin-top:14px;justify-content:flex-end;';
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = um.later || 'Later';
        cancelBtn.style.cssText = 'padding:8px 16px;border-radius:8px;border:1px solid #262B38A4A;background:transparent;color:#8991A6;cursor:pointer;';
        cancelBtn.addEventListener('click', () => overlay.remove());
        const installBtn = document.createElement('button');
        const installLabel = installType === 'docker' ? (um.how_to_update || 'How to update')
            : installType === 'manual' ? (um.download || 'Download v{version}')
            : (um.install || 'Install v{version}');
        installBtn.textContent = installLabel.replace('{version}', latestVersion);
        installBtn.style.cssText = 'padding:8px 16px;border-radius:8px;border:none;background:var(--twitch-purple,#A970FF);color:#fff;font-weight:600;cursor:pointer;';
        installBtn.addEventListener('click', async () => {
            if (installType === 'manual') {
                window.open('https://github.com/SimpliAj/twitchdropsminer/releases/latest', '_blank', 'noopener');
                overlay.remove();
                return;
            }
            installBtn.textContent = um.updating || '⏳ Updating...';
            installBtn.disabled = true;
            cancelBtn.disabled = true;
            pre.innerHTML = '';
            pre.style.fontFamily = 'monospace';
            pre.style.whiteSpace = 'pre-wrap';
            pre.style.fontSize = '.8rem';
            pre.style.color = '#ECEEF3';
            pre.textContent = (um.pulling || 'Pulling latest code from GitHub...') + '\n';
            try {
                const res = await fetch(API_BASE + '/api/self-update', { method: 'POST' });
                const json = await res.json();
                if (!res.ok) {
                    pre.textContent = json.detail || (um.error_contacting || 'Error contacting server.');
                    installBtn.style.display = 'none';
                    cancelBtn.textContent = um.close || 'Close';
                    cancelBtn.disabled = false;
                } else if (json.updating) {
                    pollDesktopUpdate(pre, um, installBtn, cancelBtn);
                } else if (json.docker || json.frozen || json.manual) {
                    pre.textContent = json.log;
                    title.textContent = json.docker ? (um.docker_detected || '🐳 Docker detected')
                        : json.manual ? (um.manual_install || '📦 Manual install')
                        : (um.frozen_detected || '🪟 Packaged Windows app');
                    installBtn.style.display = 'none';
                    cancelBtn.textContent = um.close || 'Close';
                    cancelBtn.disabled = false;
                } else {
                    pre.textContent = json.log + '\n\n' + (um.restarting_suffix || '⏳ Restarting... page will reconnect shortly.');
                    title.textContent = um.applied || '✅ Update Applied';
                }
            } catch (_) {
                pre.textContent = um.error_contacting || 'Error contacting server.';
            }
        });
        row.append(cancelBtn, installBtn);
        box.appendChild(row);
    }
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    if (withInstallBtn && latestVersion) {
        try { localStorage.setItem('tdm-update-seen', latestVersion); } catch (_) {}
    }
    return pre;
}

function showRewardModal(drop) {
    document.getElementById('wq-reward-modal')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'wq-reward-modal';
    overlay.className = 'wq-modal-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

    const modal = document.createElement('div');
    modal.className = 'wq-modal';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'wq-modal-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => overlay.remove());
    modal.appendChild(closeBtn);

    const title = document.createElement('div');
    title.className = 'wq-modal-title';
    title.textContent = drop.name;
    modal.appendChild(title);

    const benefitsList = document.createElement('div');
    benefitsList.className = 'wq-modal-benefits';
    (drop.benefits || []).forEach(b => {
        const bName = typeof b === 'string' ? b : b.name;
        const bImg = typeof b === 'object' && b.image_url ? b.image_url : null;
        const item = document.createElement('div');
        item.className = 'wq-modal-benefit';
        if (bImg) {
            const img = document.createElement('img');
            img.src = bImg; img.alt = bName;
            item.appendChild(img);
        }
        const nameEl = document.createElement('span');
        nameEl.className = 'wq-modal-benefit-name';
        nameEl.textContent = bName;
        item.appendChild(nameEl);
        benefitsList.appendChild(item);
    });
    modal.appendChild(benefitsList);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
}

function handleWantedDragEnd(e) {
    e.target.classList.remove('dragging');
    if (_pendingWantedTree) {
        const pending = _pendingWantedTree;
        _pendingWantedTree = null;
        // The drop below saves the new order first; the follow-up push re-renders anyway.
        setTimeout(() => renderWantedItems(pending), 0);
    }
    const container = document.getElementById('wanted-items-list');
    if (!container) return;
    const items = container.querySelectorAll('.sortable-item');
    const newOrder = Array.from(items).map(item => item.dataset.game);
    // Update full games_to_watch preserving any games not in wanted list
    const current = state.settings.games_to_watch || [];
    const wantedSet = new Set(newOrder);
    const extras = current.filter(g => !wantedSet.has(g));
    state.settings.games_to_watch = [...newOrder, ...extras];
    saveSettings();
    renderGamesToWatch();
}

// ==================== DOM Utilities ====================

const TRUSTED_HELP_LINKS = new Set(['https://www.twitch.tv/drops/campaigns']);

/**
 * @param {string} tag
 * @param {Record<string, string|number|boolean>} attrs
 * @param {string|number|null} text
 * @param {(el: HTMLElement) => void|null} callback
 */
function makeElement(tag, attrs = {}, text = null, callback = null) {
    const el = document.createElement(tag);
    Object.entries(attrs).forEach(([key, value]) => el.setAttribute(key, String(value)));
    if (text !== null && text !== undefined) {
        el.textContent = String(text);
    }
    if (callback) {
        callback(el);
    }
    return el;
}

function makeImageElement(src, alt, className) {
    const image = makeElement('img', { src, alt, class: className });
    image.onerror = () => {
        image.style.display = 'none';
    };
    return image;
}

function makeHelpList(tag, items) {
    return makeElement(tag, {}, null, list => {
        items.forEach(item => {
            list.appendChild(makeElement('li', {}, null, li => appendTrustedHelpContent(li, item)));
        });
    });
}

function appendTrustedHelpContent(parent, text) {
    const source = String(text);
    const tagPattern = /<(code|strong|a)\b([^>]*)>(.*?)<\/\1>/gi;
    let lastIndex = 0;
    let match;
    let matched = false;

    while ((match = tagPattern.exec(source)) !== null) {
        matched = true;
        if (match.index > lastIndex) {
            parent.appendChild(document.createTextNode(source.slice(lastIndex, match.index)));
        }
        const tagName = match[1].toLowerCase();
        const inner = match[3];
        if (tagName === 'a') {
            const hrefMatch = match[2].match(/href=(["'])(https?:\/\/[^"']+)\1/i);
            if (hrefMatch && TRUSTED_HELP_LINKS.has(hrefMatch[2])) {
                parent.appendChild(makeElement('a', { href: hrefMatch[2], target: '_blank', rel: 'noopener noreferrer' }, inner));
            } else {
                parent.appendChild(document.createTextNode(inner));
            }
        } else {
            parent.appendChild(makeElement(tagName, {}, inner));
        }
        lastIndex = tagPattern.lastIndex;
    }

    if (!matched) {
        parent.textContent = source;
        return;
    }

    if (lastIndex < source.length) {
        parent.appendChild(document.createTextNode(source.slice(lastIndex)));
    }
}

function toggleAccordion(btn) {
    const body = btn.nextElementSibling;
    const arrow = btn.querySelector('.help-accordion-arrow');
    const open = body.style.display !== 'none';
    body.style.display = open ? 'none' : '';
    arrow.textContent = open ? '▸' : '▾';
    btn.classList.toggle('open', !open);
}

function showRemoteTab(btn, targetId) {
    const block = btn.closest('.help-step-block');
    block.querySelectorAll('.help-step-content').forEach(el => el.style.display = 'none');
    block.querySelectorAll('.help-tab-btn').forEach(b => b.classList.remove('active'));
    document.getElementById(targetId).style.display = '';
    btn.classList.add('active');
}

// "Start at login": only shown when the server runs on Windows or macOS (GET /api/autostart -> supported).
async function initAutostartCard() {
    const card = document.getElementById('autostart-card');
    const toggle = document.getElementById('autostart-toggle');
    const status = document.getElementById('autostart-status');
    if (!card || !toggle || !status || toggle.dataset.bound === '1') return;
    toggle.dataset.bound = '1';

    const render = (info) => {
        toggle.checked = Boolean(info.enabled);
        status.style.color = '';
        if (info.error) {
            status.textContent = tr('gui.system.autostart_error', 'Could not change the startup setting: {error}', { error: info.error });
            status.style.color = 'var(--error, #e55)';
        } else if (info.disabled_in_task_manager) {
            status.textContent = tr('gui.system.autostart_disabled_by_user', 'Windows has this switched off under Task Manager → Startup apps. Tick the box to turn it back on.');
        } else {
            status.textContent = info.enabled
                ? tr('gui.system.autostart_on', 'Enabled — the miner starts when you sign in.')
                : tr('gui.system.autostart_off', 'Disabled.');
        }
    };

    try {
        const response = await fetch(API_BASE + '/api/autostart');
        const info = await response.json();
        if (!response.ok || !info.supported) return;
        card.style.display = '';
        render(info);
    } catch (_) {
        return;
    }

    toggle.addEventListener('change', async () => {
        const wanted = toggle.checked;
        toggle.disabled = true;
        try {
            const response = await fetch(API_BASE + '/api/autostart', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: wanted })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.detail || response.statusText);
            render(data);
        } catch (e) {
            toggle.checked = !wanted;
            render({ enabled: !wanted, error: e.message });
        } finally {
            toggle.disabled = false;
        }
    });
}

async function dumpDiagnostics() {
    const button = document.getElementById('dump-diagnostics-btn');
    const result = document.getElementById('diagnostics-result');
    if (!button || !result || button.disabled) return;
    const t = state.translations?.gui?.settings || {};
    const msg = (key, fallback) => t[key] || fallback;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    result.textContent = msg('diagnostics_saving', 'Saving diagnosis data…');
    result.style.color = '';
    const agent = navigator.userAgent || '';
    const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox'
        : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Other';
    const platform = /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS'
        : /Windows/.test(agent) ? 'Windows' : /Macintosh/.test(agent) ? 'macOS'
        : /Linux/.test(agent) ? 'Linux' : 'Other';
    try {
        const response = await fetch(API_BASE + '/api/diagnostics', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ browser: {
                width: Math.min(32000, Math.max(0, Math.round(window.innerWidth))),
                height: Math.min(32000, Math.max(0, Math.round(window.innerHeight))),
                browser, platform, tab: 'settings', online: Boolean(navigator.onLine),
                socket_connected: Boolean(typeof socket !== 'undefined' && socket && socket.connected)
            } })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success !== true || typeof data.file !== 'string') {
            result.textContent = response.status === 429
                ? msg('diagnostics_busy', 'A diagnosis dump is already running or was just saved. Wait a few seconds and try again.')
                : msg('diagnostics_error', 'Could not save diagnosis data. Try again.');
            result.style.color = 'var(--error, #e55)';
            return;
        }
        result.textContent = msg('diagnostics_saved', 'Diagnosis data saved to {path}.').replace('{path}', data.file);
        result.style.color = 'var(--success, #3c9)';
    } catch (_) {
        result.textContent = msg('diagnostics_error', 'Could not save diagnosis data. Try again.');
        result.style.color = 'var(--error, #e55)';
    } finally {
        button.disabled = false;
        button.removeAttribute('aria-busy');
    }
}

// "Twitch integrity check" card (Settings -> System): status from GET /api/integrity/status,
// helper address/key saved through /api/settings. The key is write-only: the server only says whether one is set.
let _integrityTimer = null;

async function refreshIntegrity() {
    try {
        const response = await fetch(API_BASE + '/api/integrity/status');
        if (!response.ok) return;
        state.integrity = await response.json();
        renderIntegrity();
    } catch (_) { /* keep the last status */ }
}

// Polls only while the System panel is on screen.
function setIntegrityPolling(on) {
    clearInterval(_integrityTimer);
    _integrityTimer = null;
    if (!on) return;
    refreshIntegrity();
    _integrityTimer = setInterval(() => {
        const panel = document.getElementById('settings-panel-system');
        if (!document.hidden && panel && panel.offsetParent !== null) refreshIntegrity();
    }, 15000);
}

function renderIntegrity() {
    const info = state.integrity;
    const card = document.getElementById('integrity-card');
    if (!info || !card) return;
    const text = {
        ok: ['Working', 'Twitch accepted the token, so inventory and automatic claims work.'],
        pending: ['Waiting for Twitch', "A token exists, but Twitch hasn't confirmed it yet. This updates after the next campaign reload."],
        rejected: ['Twitch rejected the token', "Drops can't be claimed automatically until this is fixed; claim them by hand under Claim manually. On a Raspberry Pi or other ARM device, an integrity helper on a normal PC fixes it."],
        none: ['No token yet', 'TDM requests one after you log in to Twitch and again when the old one expires.'],
    };
    const [title, detail] = text[info.state] || text.none;
    const box = document.getElementById('integrity-state');
    box.className = 'integrity-state ' + (info.state in text ? info.state : 'none');
    document.getElementById('integrity-state-title').textContent = tr('gui.system.integrity_state_' + info.state, title);
    document.getElementById('integrity-state-detail').textContent = tr('gui.system.integrity_state_' + info.state + '_detail', detail);
    document.getElementById('integrity-state-next').textContent = info.next_attempt_at
        ? tr('gui.system.integrity_next_attempt', 'Next attempt at {time}', { time: new Date(info.next_attempt_at).toLocaleTimeString() })
        : '';
    const source = info.source === 'helper'
        ? tr('gui.system.integrity_source_helper', 'Tokens come from: your integrity helper')
        : tr('gui.system.integrity_source_local', 'Tokens come from: this device');
    document.getElementById('integrity-meta').textContent =
        source + ' · ' + tr('gui.system.integrity_machine', 'Architecture: {machine}', { machine: info.machine });
    document.getElementById('integrity-arm-hint').hidden = !info.arm_hint;

    const urlInput = document.getElementById('integrity-helper-url');
    const keyInput = document.getElementById('integrity-helper-key');
    const env = Boolean(info.helper_from_env);
    if (!urlInput.dataset.dirty) urlInput.value = env ? '' : (state.settings.integrity_helper_url || '');
    keyInput.placeholder = state.settings.integrity_helper_key_set && !env
        ? tr('gui.system.integrity_key_saved', 'Saved - leave empty to keep it') : '';
    for (const el of [urlInput, keyInput, document.getElementById('integrity-save-btn')]) el.disabled = env;
    document.getElementById('integrity-env-note').hidden = !env;
}

function initIntegrityCard() {
    const urlInput = document.getElementById('integrity-helper-url');
    const keyInput = document.getElementById('integrity-helper-key');
    const result = document.getElementById('integrity-result');
    if (!urlInput || urlInput.dataset.bound === '1') return;
    urlInput.dataset.bound = '1';
    urlInput.addEventListener('input', () => { urlInput.dataset.dirty = '1'; });
    const show = (text, cls) => { result.textContent = text; result.className = 'integrity-result ' + cls; };
    const post = async (path, body) => {
        const response = await fetch(API_BASE + path, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        return { response, data: await response.json().catch(() => ({})) };
    };

    document.getElementById('integrity-save-btn').addEventListener('click', async () => {
        const body = { integrity_helper_url: urlInput.value.trim() };
        if (keyInput.value) body.integrity_helper_key = keyInput.value;
        try {
            const { response, data } = await post('/api/settings', body);
            if (!response.ok) { show(data.detail || ('HTTP ' + response.status), 'error'); return; }
            keyInput.value = '';
            delete urlInput.dataset.dirty;
            if (data.settings) state.settings = data.settings;
            show(tr('gui.system.integrity_saved', 'Saved. The next token comes from this setup.'), 'success');
            refreshIntegrity();
        } catch (e) {
            show(tr('gui.common.error', 'Error: {error}', { error: e.message }), 'error');
        }
    });

    const testBtn = document.getElementById('integrity-test-btn');
    testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        show(tr('gui.system.integrity_testing', 'Testing - the helper starts a browser, this can take a minute...'), '');
        try {
            const { response, data } = await post('/api/integrity/test-helper', { url: urlInput.value, key: keyInput.value });
            if (!response.ok) show(data.detail || ('HTTP ' + response.status), 'error');
            else show(data.message, data.ok ? 'success' : 'error');
        } catch (e) {
            show(tr('gui.common.error', 'Error: {error}', { error: e.message }), 'error');
        } finally {
            testBtn.disabled = false;
        }
    });

    const copyBtn = document.getElementById('integrity-copy-btn');
    copyBtn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(document.getElementById('integrity-command').textContent);
            copyBtn.textContent = tr('gui.system.integrity_copied', 'Copied');
        } catch (_) {
            window.getSelection().selectAllChildren(document.getElementById('integrity-command'));
        }
        setTimeout(() => { copyBtn.textContent = tr('gui.system.integrity_copy', 'Copy'); }, 1500);
    });
}
