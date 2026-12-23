/* ============================================================
   BACKUP / EXPORT / IMPORT
   Preserves the existing safety net: daily local backups plus
   manual JSON export/import. See electron/main.js for the
   Documents\Anda Vyapar Data\backups\ retention logic.
   ============================================================ */
let lastBackupTime = null;

function doInAppBackup() {
  try {
    const today = isoToday();
    // Scoped by account, not just by date — a global `av4_backup_<date>`
    // key meant that whichever account (or Local Mode) happened to
    // trigger the once-a-day backup FIRST on a given day silently
    // "used up" that day's slot for every other account on the same
    // device, since the check below thought a backup had already run
    // today regardless of which account actually did it.
    const backupKey = 'av4_backup_' + currentAccountKey + '_' + today;
    if (localStorage.getItem(backupKey)) return; // Already backed up today for THIS account
    const payload = JSON.stringify(buildPayload());
    localStorage.setItem(backupKey, payload);
    lastBackupTime = Date.now();
    // Clean old backups (keep last 30 per account)
    const prefix = 'av4_backup_' + currentAccountKey + '_';
    const keys = Object.keys(localStorage).filter(k => k.startsWith(prefix)).sort();
    while (keys.length > 30) { localStorage.removeItem(keys.shift()); }
    console.log('[Anda Vyapar] Daily backup created for', today);
  } catch (e) {}
}

function scheduleBackup() {
  doInAppBackup(); // Check on startup
  setInterval(doInAppBackup, 60 * 60 * 1000); // Check every hour
}

function exportJSON() {
  if (IS_ELECTRON) { doElectronExport(); return; }
  const d = buildPayload();
  const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'anda-vyapar-backup-' + isoToday() + '.json'; a.click();
  toast('JSON exported', 'ts');
}

async function doElectronExport() {
  if (IS_PYTHON_APP) { exportJSON(); return; }
  const res = await window.electronAPI.exportJSON(buildPayload());
  if (res.cancelled) return;
  if (res.ok) toast('Backup saved: ' + res.filePath, 'ts');
  else toast('Export failed', 'te');
}

function openDataFolder() {
  if (IS_ELECTRON) { window.electronAPI.openFolder(currentAccountKey); return; }
  if (IS_PYTHON_APP) { fetch('/api/open-folder').catch(() => {}); return; }
  toast(lang === 'hi' ? 'यह सुविधा सिर्फ डेस्कटॉप ऐप में है' : 'This feature is only in the desktop app', 'ti');
}

// Validates a parsed backup JSON's shape before it's allowed anywhere
// near applyPayload(). Returns { valid, error, preview } — never
// throws, so a malformed file always produces a clear message instead
// of a stack trace or silent corruption.
function validateBackupPayload(data) {
  if (!data || typeof data !== 'object') return { valid: false, error: 'Invalid backup file — not a recognizable JSON object.' };
  const hasAny = ['orders', 'partySales', 'rates', 'udhar', 'shop', 'stock', 'stockLog', 'custLedger'].some(k => k in data);
  if (!hasAny) return { valid: false, error: 'Invalid backup file — missing required Anda Vyapar data fields.' };
  // Backups made before this field existed have no `formatVersion` at
  // all — that's a known, valid legacy shape, not an error. Only a
  // version NEWER than this build understands is rejected outright,
  // since silently "importing" it would just quietly drop whatever
  // that future version added.
  if (typeof data.formatVersion === 'number' && data.formatVersion > AV_BACKUP_FORMAT_VERSION) {
    return { valid: false, error: `This backup was made with a newer version of Anda Vyapar (format v${data.formatVersion}) than this app supports (v${AV_BACKUP_FORMAT_VERSION}). Update the app before importing it.` };
  }
  if (data.orders !== undefined && !Array.isArray(data.orders)) return { valid: false, error: 'Invalid backup file — "orders" is not a list.' };
  if (data.partySales !== undefined && !Array.isArray(data.partySales)) return { valid: false, error: 'Invalid backup file — "partySales" is not a list.' };
  if (data.udhar !== undefined && typeof data.udhar !== 'object') return { valid: false, error: 'Invalid backup file — "udhar" is not a valid record.' };
  if (data.custLedger !== undefined && typeof data.custLedger !== 'object') return { valid: false, error: 'Invalid backup file — "custLedger" is not a valid record.' };
  const orderCount = Array.isArray(data.orders) ? data.orders.length : 0;
  const partyCount = Array.isArray(data.partySales) ? data.partySales.length : 0;
  const supplierCount = data.custLedger ? Object.keys(data.custLedger).length : 0;
  const udharCount = data.udhar ? Object.keys(data.udhar).length : 0;
  return {
    valid: true,
    preview: `${orderCount} order${orderCount === 1 ? '' : 's'}, ${partyCount} party sale${partyCount === 1 ? '' : 's'}, ${supplierCount} supplier${supplierCount === 1 ? '' : 's'}, ${udharCount} udhar customer${udharCount === 1 ? '' : 's'}` + (data.shop && data.shop.name ? `, shop "${data.shop.name}"` : '')
  };
}

async function _applyImportedBackupData(data) {
  const check = validateBackupPayload(data);
  if (!check.valid) { toast(check.error, 'te'); return false; }

  let crossAccountNote = '';
  if (data.accountKey && data.accountKey !== currentAccountKey) {
    const fromLabel = data.accountLabel || data.accountKey;
    const toLabel = AccountStore.currentLabel();
    crossAccountNote = lang === 'hi'
      ? `\n\n⚠️ यह बैकअप "${fromLabel}" खाते का लगता है, लेकिन आप अभी "${toLabel}" में हैं। यह फिर भी आपके वर्तमान खाते में आयात होगा।`
      : `\n\n⚠️ This backup appears to be from a different account ("${fromLabel}") than the one you're currently on ("${toLabel}"). It will still be imported into your CURRENT account if you continue.`;
  }

  const msg = (lang === 'hi'
    ? `यह बैकअप आयात करें? इसमें है: ${check.preview}\n\nयह आपके वर्तमान लोकल डेटा को बदल देगा। यह पूर्ववत नहीं किया जा सकता।${crossAccountNote}`
    : `Import this backup? It contains: ${check.preview}\n\nThis will replace your current local data. This cannot be undone.${crossAccountNote}`);
  if (!(await showConfirm(msg))) return false;

  // Safety snapshot before any destructive replacement — never skip this.
  try { localStorage.setItem('av4_backup_pre_jsonimport_' + Date.now(), JSON.stringify(buildPayload())); } catch (e) {}

  applyPayload(data); // runs orders/partySales/udhar/custLedger/stock through sanitizers
  if (typeof svQuiet === 'function') svQuiet({ allowShrink: true }); else sv();
  if (typeof SyncQueue !== 'undefined') SyncQueue.markDirty('import');
  if (typeof refreshAllWorkspaceUI === 'function') {
    refreshAllWorkspaceUI();
  } else {
    applyLang(); restoreRates(); restoreShop(); restoreSettings();
    refreshUdharDatalist(); refreshCpDatalist();
    if (typeof refreshPartyDatalist === 'function') refreshPartyDatalist();
    updUdharCount(); renderStock(); renderStockLog(); renderHist(); renderUdhar(); renderReport(); renderCustPage();
    if (typeof renderPartySales === 'function') renderPartySales();
    document.getElementById('order-count').textContent = orders.length;
  }
  toast(lang === 'hi' ? 'डेटा सफलतापूर्वक आयात हुआ!' : 'Backup imported successfully!', 'ts');
  if (typeof SyncService !== 'undefined') SyncService.manualSync();
  return true;
}

// Record-level additive backup recovery: recovers missing orders, partySales,
// udhar, suppliers, and stockLog from a backup WITHOUT duplicating existing
// records and WITHOUT overwriting newer local entries.
function recoverFromBackupAdditive(data) {
  const check = validateBackupPayload(data);
  if (!check.valid) return { ok: false, error: check.error };
  let addedOrders = 0, addedParty = 0, addedStockLog = 0;

  if (Array.isArray(data.orders)) {
    const cleanOrders = sanitizeOrders(data.orders);
    const byId = new Map(orders.map(o => [o.id, o]));
    const sigs = new Set(orders.map(o => `${o.ts}|${o.totalAmt}|${o.cname}`));
    let nextId = Math.max(counter, ...orders.map(o => o.id), ...cleanOrders.map(o => o.id), 0);
    for (const o of cleanOrders) {
      const sig = `${o.ts}|${o.totalAmt}|${o.cname}`;
      if (byId.has(o.id) || sigs.has(sig)) continue;
      const copy = Object.assign({}, o);
      if (byId.has(copy.id)) copy.id = ++nextId;
      byId.set(copy.id, copy);
      sigs.add(sig);
      orders.push(copy);
      addedOrders++;
    }
    orders.sort((a, b) => b.id - a.id);
    counter = Math.max(nextId, orders.reduce((m, o) => Math.max(m, o.id), 0));
  }

  if (Array.isArray(data.partySales)) {
    const cleanPs = sanitizePartySales(data.partySales);
    const psIds = new Set(partySales.map(s => s.id));
    for (const s of cleanPs) {
      if (!psIds.has(s.id)) {
        psIds.add(s.id);
        partySales.push(s);
        addedParty++;
      }
    }
    partySales.sort((a, b) => b.id - a.id);
  }

  if (Array.isArray(data.stockLog)) {
    const logSigs = new Set(stockLog.map(l => `${l.ts}|${l.type}|${l.note}`));
    for (const l of data.stockLog) {
      const sig = `${l.ts}|${l.type}|${l.note}`;
      if (!logSigs.has(sig)) {
        logSigs.add(sig);
        stockLog.push(l);
        addedStockLog++;
      }
    }
  }

  if (typeof reconcilePartyUdharEntries === 'function') reconcilePartyUdharEntries({ silent: true });
  if (typeof svQuiet === 'function') svQuiet(); else sv();
  if (typeof SyncQueue !== 'undefined') SyncQueue.markDirty();
  if (typeof refreshAllWorkspaceUI === 'function') refreshAllWorkspaceUI();
  return { ok: true, addedOrders, addedParty, addedStockLog };
}

async function doElectronImport() {
  if (!IS_ELECTRON || !window.electronAPI || typeof window.electronAPI.importJSON !== 'function') {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = async () => {
      const file = inp.files && inp.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        await _applyImportedBackupData(parsed);
      } catch (e) {
        toast(lang === 'hi' ? 'फ़ाइल पढ़ने में विफल' : 'Could not read that JSON file', 'te');
      }
    };
    inp.click();
    return;
  }
  const res = await window.electronAPI.importJSON();
  if (res.cancelled) return;
  if (!res.ok) { toast(lang === 'hi' ? 'फ़ाइल पढ़ने में विफल' : 'Could not read that file', 'te'); return; }
  await _applyImportedBackupData(res.data);
}

// Called after every local save; syncs in the background if a
// cloud session exists. Never blocks the UI or the caller.
async function svSync() {
  sv();
  if (typeof SyncService !== 'undefined') SyncService.syncInBackground();
}

// Explicit, confirmation-gated reset for the CURRENT account's local
// data only (Guest, or the signed-in user — whichever is active right
// now). This never touches cloud data and never runs automatically —
// it exists so a device that's accumulated old test/demo data across
// many sessions can be given a clean slate on purpose, without ever
// silently wiping a real business's history on every launch.
async function resetLocalWorkspace() {
  const accountLabel = AccountStore.currentLabel();
  const msg = lang === 'hi'
    ? `"${accountLabel}" का सारा लोकल डेटा (ऑर्डर, स्टॉक, उधार, सप्लायर, दरें) हटा दिया जाएगा। यह पूर्ववत नहीं किया जा सकता। क्लाउड डेटा प्रभावित नहीं होगा। जारी रखें?`
    : `This will permanently erase ALL local data for "${accountLabel}" — orders, stock, udhar, suppliers, and rates. This cannot be undone. Cloud data (if any) is not affected. Continue?`;
  if (!(await showConfirm(msg, {danger:true}))) return;
  // One more explicit confirmation for a genuinely destructive action.
  if (!(await showConfirm(lang === 'hi' ? 'पक्का? यह स्थायी है।' : 'Are you absolutely sure? This is permanent.', {danger:true}))) return;

  try { localStorage.setItem('av4_backup_pre_reset_' + Date.now(), JSON.stringify(buildPayload())); } catch (e) {}

  resetBusinessState();
  if (typeof svQuiet === 'function') svQuiet({ isReset: true }); else sv();
  // sv() marks the sync queue dirty (correct for a normal business
  // change), but a local-only reset must NEVER reach the cloud — the
  // confirmation dialog above explicitly promises "Cloud data is not
  // affected." Without clearing SyncQueue and sync fingerprints, the
  // next background sync would see the dirty flag and push blank state
  // over cloud data or diff against stale fingerprints.
  if (typeof SyncQueue !== 'undefined') SyncQueue.clear();
  try { localStorage.removeItem('av4_sync_fp_' + (typeof currentAccountKey !== 'undefined' ? currentAccountKey : 'guest')); } catch (e) {}
  if (typeof refreshAllWorkspaceUI === 'function') {
    refreshAllWorkspaceUI();
  } else {
    applyLang(); restoreRates(); restoreShop(); restoreSettings();
    refreshUdharDatalist(); refreshCpDatalist();
    if (typeof refreshPartyDatalist === 'function') refreshPartyDatalist();
    updUdharCount(); renderStock(); renderStockLog(); renderHist(); renderUdhar(); renderReport(); renderCustPage();
    if (typeof renderPartySales === 'function') renderPartySales();
    document.getElementById('order-count').textContent = orders.length;
  }
  toast(lang === 'hi' ? 'लोकल डेटा रीसेट हो गया' : 'Local workspace reset', 'ts');
}

// ── DELETE CLOUD DATA — a genuinely separate, stronger action than
// resetLocalWorkspace() above. Only reachable when signed in (the UI
// hides delete-cloud-section otherwise via updateAccountUI()). Deletes
// the account's rows from Supabase, THEN also clears the local copy
// so the two don't disagree with each other afterward — leaving the
// local cache full while the cloud is empty would just mean the next
// sync silently re-uploads everything that was just deleted.
function deleteCloudAccountData() {
  if (typeof AuthService === 'undefined' || !AuthService.getUser()) {
    toast(lang === 'hi' ? 'यह सिर्फ साइन-इन खातों के लिए है' : 'This is only for signed-in accounts', 'te');
    return;
  }
  document.getElementById('delete-cloud-confirm-input').value = '';
  document.getElementById('delete-cloud-confirm-btn').disabled = true;
  document.getElementById('delete-cloud-modal').style.display = 'flex';
  document.getElementById('delete-cloud-confirm-input').focus();
}
function closeDeleteCloudModal() {
  document.getElementById('delete-cloud-modal').style.display = 'none';
}
async function confirmDeleteCloudAccountData() {
  const input = document.getElementById('delete-cloud-confirm-input');
  if (input.value.trim() !== 'RESET') return; // belt-and-suspenders; button is already disabled until this matches
  const btn = document.getElementById('delete-cloud-confirm-btn');
  btn.disabled = true;
  btn.textContent = lang === 'hi' ? 'हटाया जा रहा है...' : 'Deleting...';

  try { localStorage.setItem('av4_backup_pre_clouddelete_' + Date.now(), JSON.stringify(buildPayload())); } catch (e) {}

  // Bug fix (error-handling audit, spec section 21): this used to have
  // no try/catch around the actual delete call. If deleteAllCloudData()
  // THREW instead of returning {ok:false} (a real possibility — network
  // errors, an unexpected Supabase response shape), execution jumped
  // straight out of this function: the button stayed disabled and
  // stuck on "Deleting...", the modal stayed open, and the user saw no
  // error at all — a genuine stuck-state bug, not a hypothetical one.
  try {
    const result = await SyncService.deleteAllCloudData();
    closeDeleteCloudModal();
    if (!result.ok) {
      toast((lang === 'hi' ? 'कुछ टेबल हटाने में विफल: ' : 'Some tables failed to delete: ') + (result.failures || []).join('; '), 'te');
      return; // local data is deliberately NOT cleared if the cloud delete was incomplete —
              // better to have a stale local copy you can retry from than to lose it too.
    }
    resetBusinessState();
    if (typeof svQuiet === 'function') svQuiet({ isReset: true }); else sv();
    if (typeof SyncQueue !== 'undefined') SyncQueue.clear();
    try { localStorage.removeItem('av4_sync_fp_' + (typeof currentAccountKey !== 'undefined' ? currentAccountKey : 'guest')); } catch (e) {}
    if (typeof refreshAllWorkspaceUI === 'function') {
      refreshAllWorkspaceUI();
    } else {
      applyLang(); restoreRates(); restoreShop(); restoreSettings();
      refreshUdharDatalist(); refreshCpDatalist();
      if (typeof refreshPartyDatalist === 'function') refreshPartyDatalist();
      updUdharCount(); renderStock(); renderStockLog(); renderHist(); renderUdhar(); renderReport(); renderCustPage();
      if (typeof renderPartySales === 'function') renderPartySales();
      document.getElementById('order-count').textContent = orders.length;
    }
    toast(lang === 'hi' ? 'क्लाउड डेटा स्थायी रूप से हटाया गया' : 'Cloud data permanently deleted', 'ts');
  } catch (e) {
    closeDeleteCloudModal();
    // Never hide the actual error — this used to show a fixed generic
    // message for any exception, which is exactly what made the
    // syncService.js bug (see its doc comment) impossible to diagnose
    // from the outside. Any future unexpected failure now surfaces its
    // real message too.
    toast((lang === 'hi' ? 'हटाने में त्रुटि: ' : 'Delete failed: ') + (e && e.message ? e.message : String(e)), 'te');
  } finally {
    // Guaranteed cleanup regardless of success, {ok:false}, or a thrown
    // exception — the button must never stay stuck disabled.
    btn.disabled = false;
    btn.textContent = lang === 'hi' ? 'स्थायी रूप से हटाएं' : 'Delete Permanently';
  }
}
