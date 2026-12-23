/* ============================================================
   SAVE WORKER
   ------------------------------------------------------------
   Root-cause fix (V22 stability pass, item 2): JSON.stringify() of
   the full local dataset ran synchronously on the Electron MAIN
   process before this, right before an already-async writeFile. For
   a very large dataset that stringify call itself could take enough
   time to delay the main process from servicing OTHER work queued on
   it at the same moment — other IPC calls, native window messages —
   for however long the stringify took. Not the same mechanism as the
   renderer input freeze (already fixed via the confirm() dialog
   removal — that one directly blocked keyboard/mouse events), but a
   real, separate way a large save could make the app feel briefly
   less responsive.

   This runs the stringify AND the write on a dedicated worker thread
   instead, so the main process's own event loop is never occupied by
   it — a genuinely separate OS-scheduled thread, not just a promise
   on the same thread. One worker is spawned per save and exits when
   done; save calls are already debounced (see localStore.js's 400ms
   debounce) and chained (see _writeInFlight), so saves are infrequent
   enough that per-save worker startup cost (a few ms) is a non-issue,
   and avoids the added complexity/failure surface of keeping a
   long-lived worker alive across the app's whole session.

   FINAL AUDIT FIX (data integrity, spec section 9): this used to call
   fs.writeFileSync() directly on the real data.json path. A crash,
   power loss, or forced app-kill DURING that write (however unlikely
   the timing) would leave data.json truncated/partially-written —
   the very next launch would then either fail to parse it or load a
   corrupted fragment, silently destroying the account's entire local
   business history with no recovery path. Writing to a temp file in
   the SAME directory (so it's on the same filesystem/volume) and then
   renaming it over the real file is the standard atomic-write
   pattern: fs.renameSync is an atomic filesystem operation on both
   Windows and POSIX, so at every instant either the OLD complete file
   or the NEW complete file exists at the real path — never a partial
   one. The previous, still-intact file is also copied to a
   `.bak` sibling right before the swap (best-effort, never blocks the
   real save on failure) as one more line of defense specifically
   against "the new write itself was bad" (e.g. a caller accidentally
   serializing a corrupted/half-updated in-memory state) — restorable
   manually from the account's data folder if that ever happens.
   ============================================================ */
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');

const filePath = workerData.filePath;
const dir = path.dirname(filePath);
const tmpPath = path.join(dir, '.tmp-' + path.basename(filePath) + '-' + process.pid + '-' + Date.now());
const bakPath = filePath + '.bak';

function hasBusinessRecords(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return (Array.isArray(obj.orders) && obj.orders.length > 0) ||
    (Array.isArray(obj.partySales) && obj.partySales.length > 0) ||
    (obj.udhar && Object.keys(obj.udhar).length > 0) ||
    (obj.custLedger && Object.keys(obj.custLedger).length > 0) ||
    (obj.stock && Number(obj.stock.eggs) > 0);
}

try {
  if (!workerData.payload || typeof workerData.payload !== 'object') {
    throw new Error('Refusing to persist invalid non-object payload');
  }
  const json = JSON.stringify(workerData.payload, null, 2);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // Best-effort previous-version snapshot — never overwrite a good .bak
  // with an empty/corrupted file, and preserve an emergency snapshot if
  // record counts drop unexpectedly.
  try {
    if (fs.existsSync(filePath)) {
      const prevRaw = fs.readFileSync(filePath, 'utf8');
      const prevObj = JSON.parse(prevRaw);
      const prevValid = prevObj && typeof prevObj === 'object';
      if (prevValid) {
        const prevOrders = Array.isArray(prevObj.orders) ? prevObj.orders.length : 0;
        const nextOrders = Array.isArray(workerData.payload.orders) ? workerData.payload.orders.length : 0;
        if (prevOrders >= 10 && nextOrders < Math.floor(prevOrders * 0.7)) {
          const snapPath = path.join(dir, 'pre-shrink-' + Date.now() + '.json');
          fs.copyFileSync(filePath, snapPath);
        }
        if (hasBusinessRecords(prevObj) || !hasBusinessRecords(workerData.payload)) {
          fs.copyFileSync(filePath, bakPath);
        }
      }
    }
  } catch (bakErr) { /* non-fatal — never block the real save */ }

  fs.renameSync(tmpPath, filePath); // atomic swap — no partially-written data.json is ever observable
  parentPort.postMessage({ ok: true });
} catch (err) {
  // Clean up the leftover temp file so it can't accumulate across
  // repeated failures (e.g. disk full) — best-effort, ignore any
  // secondary error from the cleanup itself.
  try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (cleanupErr) { /* ignore */ }
  parentPort.postMessage({ ok: false, error: String((err && err.message) || err) });
}
