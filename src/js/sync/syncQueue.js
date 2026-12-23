/* ============================================================
   SYNC QUEUE
   Local save always happens first (localStore.js). This module
   just tracks "there are changes Supabase hasn't seen yet" and
   survives an app restart. It never blocks billing.
   ============================================================ */
const SyncQueue = (function () {
  // Scoped per account (guest included) — a single shared key here
  // was a real bug: Account A going offline and making a change would
  // set one global "changes waiting" flag, and if Account B (or
  // guest) later synced successfully for an unrelated reason, that
  // SAME flag got cleared — silently losing track of Account A's
  // still-actually-pending change, and showing Account B a stale
  // "changes waiting" state that was never really theirs.
  function qkey() { return 'av4_sync_dirty_since_' + currentAccountKey; }
  function vkey() { return 'av4_sync_dirty_version_' + currentAccountKey; }
  function ckey() { return 'av4_sync_pending_count_' + currentAccountKey; }
  function lkey() { return 'av4_sync_last_ok_' + currentAccountKey; }
  function tkey() { return 'av4_sync_tombstones_' + currentAccountKey; }

  function markDirty() {
    if (!localStorage.getItem(qkey())) localStorage.setItem(qkey(), String(Date.now()));
    const v = parseInt(localStorage.getItem(vkey()) || '0', 10) + 1;
    const c = parseInt(localStorage.getItem(ckey()) || '0', 10) + 1;
    localStorage.setItem(vkey(), String(v));
    localStorage.setItem(ckey(), String(c));
    renderQueueDisplay();
  }

  function clear() {
    localStorage.removeItem(qkey());
    localStorage.removeItem(vkey());
    localStorage.removeItem(ckey());
    renderQueueDisplay();
  }

  function clearIfUnchangedSince(versionAtStart) {
    const current = parseInt(localStorage.getItem(vkey()) || '0', 10);
    if (current !== versionAtStart) { renderQueueDisplay(); return false; }
    clear();
    return true;
  }

  function recordVerifiedSync() {
    try { localStorage.setItem(lkey(), String(Date.now())); } catch (e) {}
    renderQueueDisplay();
  }

  function lastVerifiedSyncAt() {
    const v = localStorage.getItem(lkey());
    return v ? parseInt(v, 10) : null;
  }

  function pendingCount() {
    if (!isDirty()) return 0;
    return Math.max(1, parseInt(localStorage.getItem(ckey()) || '1', 10));
  }

  function isDirty() { return !!localStorage.getItem(qkey()); }
  function dirtySince() { const v = localStorage.getItem(qkey()); return v ? parseInt(v) : null; }
  function dirtyVersion() { return parseInt(localStorage.getItem(vkey()) || '0', 10); }

  function _readTombstones() {
    try {
      const raw = JSON.parse(localStorage.getItem(tkey()) || '{}');
      return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    } catch (e) { return {}; }
  }
  function _writeTombstones(obj) {
    try { localStorage.setItem(tkey(), JSON.stringify(obj)); } catch (e) {}
  }
  function addTombstone(kind, id) {
    if (!kind || id == null) return;
    const all = _readTombstones();
    const list = Array.isArray(all[kind]) ? all[kind] : [];
    const k = String(id);
    const existing = list.find(x => String(x.id) === k);
    if (existing) {
      existing.at = Date.now();
      existing.syncedAt = null;
    } else {
      list.push({ id: k, at: Date.now(), syncedAt: null });
    }
    all[kind] = list;
    _writeTombstones(all);
    if (IS_ELECTRON && window.electronAPI && typeof window.electronAPI.addTombstone === 'function') {
      window.electronAPI.addTombstone(currentAccountKey, kind, k).catch(() => {});
    }
  }
  function hasTombstone(kind, id) {
    if (!kind || id == null) return false;
    const all = _readTombstones();
    const list = Array.isArray(all[kind]) ? all[kind] : [];
    const k = String(id);
    return list.some(x => x && String(x.id) === k);
  }
  function markTombstonesSynced() {
    const all = _readTombstones();
    const now = Date.now();
    const cutoff = now - (30 * 24 * 60 * 60 * 1000);
    // Unsynced tombstones NEVER expire regardless of how many days (>30) offline.
    // Only tombstones durably acknowledged by cloud AND older than 30d are pruned.
    for (const kind of Object.keys(all)) {
      const list = Array.isArray(all[kind]) ? all[kind] : [];
      all[kind] = list
        .map(x => x ? Object.assign({}, x, { syncedAt: x.syncedAt || now }) : null)
        .filter(x => x && (!x.syncedAt || x.syncedAt >= cutoff));
    }
    _writeTombstones(all);
    if (IS_ELECTRON && window.electronAPI && typeof window.electronAPI.markTombstonesSynced === 'function') {
      window.electronAPI.markTombstonesSynced(currentAccountKey).catch(() => {});
    }
  }

  function hydrateFromDb(dbPendingCount, dbLastSyncAt) {
    if (dbLastSyncAt && !localStorage.getItem(lkey())) {
      try { localStorage.setItem(lkey(), String(dbLastSyncAt)); } catch (e) {}
    }
    if (dbPendingCount > 0) {
      if (!localStorage.getItem(qkey())) localStorage.setItem(qkey(), String(Date.now()));
      const cur = parseInt(localStorage.getItem(ckey()) || '0', 10);
      if (dbPendingCount > cur) localStorage.setItem(ckey(), String(dbPendingCount));
      const v = parseInt(localStorage.getItem(vkey()) || '0', 10);
      if (v === 0) localStorage.setItem(vkey(), '1');
    }
    renderQueueDisplay();
  }

  return {
    markDirty, clear, clearIfUnchangedSince, isDirty, dirtySince, dirtyVersion,
    pendingCount, recordVerifiedSync, lastVerifiedSyncAt,
    addTombstone, hasTombstone, markTombstonesSynced, hydrateFromDb
  };
})();

// ── SYNC STATUS UI ────────────────────────────────────────
// Explicit states only — "Synced" is never shown unless a push
// genuinely succeeded. States: 'on' (🟢 synced), 'spin' (🔄 syncing),
// 'connecting', 'waiting' (🟡 offline, changes queued), 'error'
// (🔴 online but the last sync attempt failed), 'off' (offline, no
// pending changes), 'unconfigured' (⚪ local mode / not signed in).
function setSyncStatus(state) {
  const dot = document.getElementById('sync-dot');
  const txt = document.getElementById('sync-txt');
  const pill = document.getElementById('sync-pill');
  if (!dot || !txt) return;
  const pCount = SyncQueue.pendingCount();
  const lastOk = SyncQueue.lastVerifiedSyncAt();
  const lastOkStr = lastOk ? new Date(lastOk).toLocaleTimeString('en-IN') : '';
  if (state === 'local_error') {
    dot.style.background = '#f44336'; dot.style.animation = '';
    txt.textContent = lang === 'hi' ? '⚠️ लोकल सेव विफल' : '⚠️ Local save failed';
  } else if (state === 'on' && pCount === 0) {
    dot.style.background = '#4CAF50'; dot.style.animation = '';
    txt.textContent = lang === 'hi' ? '🟢 सिंक हो गया' : '🟢 Synced';
    if (pill && lastOkStr) pill.title = (lang === 'hi' ? 'आखिरी सिंक: ' : 'Last verified sync: ') + lastOkStr;
  } else if (state === 'on' && pCount > 0) {
    dot.style.background = '#FF9800'; dot.style.animation = '';
    txt.textContent = (lang === 'hi' ? '🟡 सिंक बाकी' : '🟡 Sync pending') + ` (${pCount})`;
  } else if (state === 'spin') {
    dot.style.background = '#FFC107'; dot.style.animation = 'blink .6s infinite';
    txt.textContent = lang === 'hi' ? '🔄 सिंक हो रहा है...' : '🔄 Syncing...';
  } else if (state === 'connecting') {
    dot.style.background = '#FFC107'; dot.style.animation = 'blink .6s infinite';
    txt.textContent = lang === 'hi' ? '🔄 कनेक्ट हो रहा है...' : '🔄 Connecting...';
  } else if (state === 'unconfigured') {
    dot.style.background = '#9E9E9E'; dot.style.animation = '';
    txt.textContent = lang === 'hi' ? '⚪ लोकल सेव' : '⚪ Saved locally';
  } else if (state === 'error') {
    dot.style.background = '#f44336'; dot.style.animation = '';
    txt.textContent = (lang === 'hi' ? '🔴 सिंक विफल' : '🔴 Sync failed') + (pCount > 0 ? ` (${pCount})` : '');
  } else if (state === 'waiting') {
    dot.style.background = '#FF9800'; dot.style.animation = '';
    txt.textContent = (lang === 'hi' ? '🟡 ऑफलाइन — लोकल सेव' : '🟡 Offline — saved locally') + (pCount > 0 ? ` (${pCount})` : '');
  } else {
    const dirty = SyncQueue.isDirty();
    dot.style.background = dirty ? '#FF9800' : '#9E9E9E'; dot.style.animation = '';
    txt.textContent = dirty
      ? (lang === 'hi' ? '🟡 ऑफलाइन — सिंक बाकी' : '🟡 Offline — sync pending') + (pCount > 0 ? ` (${pCount})` : '')
      : (lang === 'hi' ? '⚪ ऑफलाइन — लोकल सेव' : '⚪ Offline — saved locally');
  }
  sbConnected = (state === 'on' && pCount === 0);
  updateConnStatusBadge(state);
}

function updateConnStatusBadge(state) {
  const badge = document.getElementById('conn-status-badge');
  const dot = document.getElementById('conn-dot');
  const lbl = document.getElementById('conn-label');
  if (!badge) return;
  const pCount = SyncQueue.pendingCount();
  const lastOk = SyncQueue.lastVerifiedSyncAt();
  const lastOkStr = lastOk ? new Date(lastOk).toLocaleString('en-IN') : '';
  if (state === 'local_error') {
    badge.style.background = 'var(--rbg)'; badge.style.borderColor = 'var(--rb)';
    dot.style.background = 'var(--red)'; lbl.style.color = 'var(--red)';
    lbl.textContent = lang === 'hi' ? '⚠️ लोकल डिस्क सेव विफल — तुरंत बैकअप एक्सपोर्ट करें' : '⚠️ Local save failed — export a backup immediately';
  } else if (state === 'on' && pCount === 0) {
    badge.style.background = 'var(--gbg)'; badge.style.borderColor = 'var(--gb)';
    dot.style.background = 'var(--grn)'; lbl.style.color = 'var(--grn)';
    lbl.textContent = (lang === 'hi' ? '🟢 ऑनलाइन — सिंक हो गया' : '🟢 Online — All data synced') + (lastOkStr ? ' · ' + lastOkStr : '');
  } else if (state === 'spin' || state === 'connecting') {
    badge.style.background = 'var(--ambg)'; badge.style.borderColor = '#EF9F27';
    dot.style.background = '#EF9F27'; lbl.style.color = 'var(--amb)';
    lbl.textContent = state === 'spin' ? (lang === 'hi' ? '🔄 सिंक हो रहा है...' : '🔄 Syncing...') : (lang === 'hi' ? '🔄 कनेक्ट हो रहा है...' : '🔄 Connecting...');
  } else if (state === 'unconfigured') {
    badge.style.background = 'var(--s2)'; badge.style.borderColor = 'var(--bdr)';
    dot.style.background = 'var(--t3)'; lbl.style.color = 'var(--t2)';
    lbl.textContent = lang === 'hi' ? '⚪ स्थानीय मोड — साइन इन नहीं' : '⚪ Saved locally — Not signed in';
  } else if (state === 'error') {
    badge.style.background = 'var(--rbg)'; badge.style.borderColor = 'var(--rb)';
    dot.style.background = 'var(--red)'; lbl.style.color = 'var(--red)';
    lbl.textContent = (lang === 'hi' ? '🔴 सिंक विफल — बाद में फिर कोशिश होगी' : '🔴 Sync failed — will retry automatically') + (pCount > 0 ? ` (${pCount} pending)` : '');
  } else if (state === 'waiting' || (state === 'on' && pCount > 0)) {
    badge.style.background = 'var(--ambg)'; badge.style.borderColor = '#EF9F27';
    dot.style.background = '#EF9F27'; lbl.style.color = 'var(--amb)';
    lbl.textContent = (lang === 'hi' ? '🟡 बदलाव सिंक होने बाकी' : '🟡 Offline — changes waiting to sync') + (pCount > 0 ? ` (${pCount})` : '');
  } else {
    badge.style.background = 'var(--s2)'; badge.style.borderColor = 'var(--bdr)';
    dot.style.background = SyncQueue.isDirty() ? '#EF9F27' : 'var(--t3)';
    lbl.style.color = SyncQueue.isDirty() ? 'var(--amb)' : 'var(--t2)';
    lbl.textContent = SyncQueue.isDirty()
      ? (lang === 'hi' ? '🟡 ऑफलाइन — बदलाव सिंक होने बाकी' : '🟡 Offline — changes waiting to sync') + (pCount > 0 ? ` (${pCount})` : '')
      : (lang === 'hi' ? '⚪ ऑफलाइन — स्थानीय बिलिंग सक्रिय' : '⚪ Offline — saved locally');
  }
  const banner = document.getElementById('offline-banner');
  if (banner) {
    if (state === 'off' || state === 'waiting' || state === 'unconfigured') banner.classList.add('show');
    else banner.classList.remove('show');
  }
}

function renderQueueDisplay() {
  const lb = document.getElementById('last-backup-time');
  if (lb) lb.textContent = (typeof lastBackupTime !== 'undefined' && lastBackupTime) ? new Date(lastBackupTime).toLocaleString('en-IN') : (lang === 'hi' ? 'अभी तक नहीं' : 'Not yet');
  const el = document.getElementById('queue-list-display');
  if (!el) return;
  const pCount = SyncQueue.pendingCount();
  const lastOk = SyncQueue.lastVerifiedSyncAt();
  if (!SyncQueue.isDirty()) {
    if (!lastOk) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    el.innerHTML = `<div style="padding:5px 8px;background:var(--gbg);border-radius:6px;font-size:12px;color:var(--grn)">
      ${lang === 'hi' ? 'आखिरी सत्यापित सिंक: ' : 'Last verified sync: '}${new Date(lastOk).toLocaleString('en-IN')}
    </div>`;
    return;
  }
  el.style.display = 'block';
  const since = SyncQueue.dirtySince();
  el.innerHTML = `<div style="padding:5px 8px;background:var(--ambg);border-radius:6px;font-size:12px;color:var(--amb)">
    ${lang === 'hi' ? `सिंक बाकी (${pCount} बदलाव)` : `Pending sync (${pCount} change${pCount === 1 ? '' : 's'})`} ${since ? '· ' + new Date(since).toLocaleTimeString('en-IN') : ''}
  </div>`;
}
