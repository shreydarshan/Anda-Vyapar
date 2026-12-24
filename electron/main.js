const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  Menu
} = require('electron');

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { Worker } = require('worker_threads');
const { execFile } = require('child_process');
const sqliteStore = require('./sqliteStore');
const printerSpooler = require('./printerSpooler');

// ── SINGLE APPLICATION INSTANCE LOCK ──────────────────────────────────
// Must run before any storage/backup initialization so two processes can
// never concurrently write to the same account data.json or .bak file.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// Windows-only renderer freeze workaround.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch(
    'disable-features',
    'CalculateNativeWinOcclusion'
  );
}

// ── ENV / CONFIG ──────────────────────────────────────────────────────
function loadEnvFile() {
  const envPath = path.join(__dirname, '..', '.env');
  const env = {};

  try {
    const raw = fs.readFileSync(envPath, 'utf8');

    raw.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith('#')) return;

      const idx = trimmed.indexOf('=');
      if (idx === -1) return;

      const key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1).trim();

      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }

      env[key] = val;
    });
  } catch (e) {
    // No .env file: the app can still run in local-only mode.
  }

  return env;
}

const ENV = loadEnvFile();

// ── DATA FOLDER ───────────────────────────────────────────────────────
function getDataFolder() {
  const dir = path.join(
    os.homedir(),
    'Documents',
    'Anda Vyapar Data'
  );

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'backups'), {
      recursive: true
    });

    fs.writeFileSync(
      path.join(dir, 'README.txt'),
      [
        'Anda Vyapar - Egg Business Manager',
        '====================================',
        'This folder stores ALL your business data.',
        'DO NOT delete this folder!',
        '',
        '  data.json   - All orders, udhar, rates, stock (auto-saved)',
        '  backups\\    - Daily automatic backups (last 30 days)',
        '',
        'Created: ' + new Date().toLocaleString()
      ].join('\r\n'),
      'utf8'
    );
  }

  return dir;
}

const DATA_FOLDER = getDataFolder();
const ACCOUNTS_DIR = path.join(DATA_FOLDER, 'accounts');
const BACKUP_DIR = path.join(DATA_FOLDER, 'backups');

// ── LEGACY DATA MIGRATION ─────────────────────────────────────────────
(function migrateLegacyDataFile() {
  const legacyFile = path.join(DATA_FOLDER, 'data.json');
  const guestDir = path.join(ACCOUNTS_DIR, 'guest');
  const guestFile = path.join(guestDir, 'data.json');

  if (
    fs.existsSync(legacyFile) &&
    !fs.existsSync(guestFile)
  ) {
    fs.mkdirSync(guestDir, { recursive: true });
    fs.copyFileSync(legacyFile, guestFile);

    // Keep the original file as a safety net.
  }
})();

// ── ACCOUNT-SCOPED DATA FILES ─────────────────────────────────────────
function sanitizeAccountKey(key) {
  const k = String(key || 'guest').replace(
    /[^a-zA-Z0-9_-]/g,
    ''
  );

  return k || 'guest';
}

function dataFileFor(accountKey) {
  const dir = path.join(
    ACCOUNTS_DIR,
    sanitizeAccountKey(accountKey)
  );

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return path.join(dir, 'data.json');
}

// ── DAILY BACKUP ──────────────────────────────────────────────────────
function doDailyBackup() {
  if (!fs.existsSync(ACCOUNTS_DIR)) return;

  const now = new Date();
  const today =
    now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0');

  const accountDirs = fs.readdirSync(
    ACCOUNTS_DIR,
    { withFileTypes: true }
  ).filter(d => d.isDirectory());

  accountDirs.forEach(({ name: accountKey }) => {
    const dataFile = path.join(
      ACCOUNTS_DIR,
      accountKey,
      'data.json'
    );

    if (!fs.existsSync(dataFile)) return;

    const acctBackupDir = path.join(
      BACKUP_DIR,
      accountKey
    );

    if (!fs.existsSync(acctBackupDir)) {
      fs.mkdirSync(acctBackupDir, { recursive: true });
    }

    const dest = path.join(
      acctBackupDir,
      `data-backup-${today}.json`
    );

    const destDb = path.join(acctBackupDir, `db-backup-${today}.db`);
    const dbFile = path.join(ACCOUNTS_DIR, accountKey, 'anda.db');
    if (fs.existsSync(dbFile) && !fs.existsSync(destDb)) {
      sqliteStore.backupDatabase(ACCOUNTS_DIR, accountKey, destDb).then(() => {
        const dbFiles = fs.readdirSync(acctBackupDir).filter(f => f.startsWith('db-backup-')).sort();
        while (dbFiles.length > 30) {
          try { fs.unlinkSync(path.join(acctBackupDir, dbFiles.shift())); } catch (e) {}
        }
      }).catch(() => {});
    }

    if (!fs.existsSync(dest)) {
      try {
        const raw = fs.readFileSync(dataFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return;
      } catch (e) {
        return; // Never overwrite/create a daily backup from a corrupt file
      }
      fs.copyFileSync(dataFile, dest);

      const files = fs.readdirSync(acctBackupDir)
        .filter(f => f.startsWith('data-backup-'))
        .sort();

      while (files.length > 30) {
        try {
          fs.unlinkSync(
            path.join(acctBackupDir, files.shift())
          );
        } catch (e) {}
      }
    }
  });
}

function validateLoadedPayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return ('orders' in obj) || ('rates' in obj) || ('udhar' in obj) || ('shop' in obj) || ('stock' in obj) || ('partySales' in obj) || ('custLedger' in obj);
}

// Public runtime configuration.
ipcMain.handle('av-config', () => ({
  supabaseUrl: ENV.SUPABASE_URL || '',
  supabasePublishableKey:
    ENV.SUPABASE_PUBLISHABLE_KEY || ''
}));

// Load account data from transactional SQLite (with automatic non-destructive
// JSON-to-SQLite migration on first launch, and .db backup / JSON recovery on corruption).
ipcMain.handle('av-load', async (event, accountKey) => {
  const acctKey = sanitizeAccountKey(accountKey);
  const file = dataFileFor(acctKey);
  const acctBackupDir = path.join(BACKUP_DIR, acctKey);

  try {
    const res = sqliteStore.loadWorkspace(ACCOUNTS_DIR, BACKUP_DIR, acctKey);
    return {
      ok: true,
      data: res.data,
      migration: res.migration,
      folder: path.dirname(file)
    };
  } catch (dbErr) {
    console.error('[Anda Vyapar] SQLite load/integrity failed for', acctKey, dbErr.message);
    sqliteStore.closeDb(acctKey);
    // Preserve damaged DB + WAL/SHM files before attempting recovery
    const dbFile = sqliteStore.dbPathFor(ACCOUNTS_DIR, acctKey);
    const stamp = Date.now();
    for (const ext of ['', '-wal', '-shm']) {
      const p = dbFile + ext;
      if (fs.existsSync(p)) {
        try { fs.renameSync(p, p + '.corrupt-' + stamp); } catch (e) {}
      }
    }
    // Try newest verified SQLite backup first
    try {
      if (fs.existsSync(acctBackupDir)) {
        const dbBaks = fs.readdirSync(acctBackupDir).filter(f => f.startsWith('db-backup-') && f.endsWith('.db')).sort().reverse();
        for (const b of dbBaks) {
          try {
            fs.copyFileSync(path.join(acctBackupDir, b), dbFile);
            const recovered = sqliteStore.loadWorkspace(ACCOUNTS_DIR, BACKUP_DIR, acctKey);
            return { ok: true, data: recovered.data, recoveredFrom: 'sqlite-backup:' + b, folder: path.dirname(file) };
          } catch (e) {
            sqliteStore.closeDb(acctKey);
            try { if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile); } catch (_) {}
          }
        }
      }
    } catch (e) {}
    return { ok: false, error: dbErr.message };
  }
});

const _activeSavePromises = new Set();

// Save account data using a worker thread.
function saveViaWorker(filePath, payload) {
  const p = new Promise((resolve, reject) => {
    let settled = false;

    const worker = new Worker(
      path.join(__dirname, 'saveWorker.js'),
      { workerData: { filePath, payload } }
    );

    const timer = setTimeout(() => {
      if (settled) return;

      settled = true;
      worker.terminate();
      reject(new Error('Save timed out'));
    }, 15000);

    worker.once('message', msg => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      worker.terminate();

      if (msg && msg.ok) {
        resolve();
      } else {
        reject(
          new Error(
            (msg && msg.error) || 'Save worker failed'
          )
        );
      }
    });

    worker.once('error', err => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      worker.terminate();
      reject(err);
    });
  });
  _activeSavePromises.add(p);
  p.finally(() => _activeSavePromises.delete(p));
  return p;
}

ipcMain.handle(
  'av-save',
  async (event, payload, accountKey, opts) => {
    try {
      return sqliteStore.saveWorkspaceAtomic(ACCOUNTS_DIR, accountKey, payload, opts || {});
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
);

ipcMain.handle('av-tombstone', (event, accountKey, entityType, entityId) => {
  try {
    sqliteStore.addTombstone(ACCOUNTS_DIR, accountKey, entityType, entityId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('av-tombstones-synced', (event, accountKey) => {
  try {
    sqliteStore.markTombstonesSynced(ACCOUNTS_DIR, accountKey);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('av-outbox-ack', (event, accountKey) => {
  try {
    return sqliteStore.ackOutbox(ACCOUNTS_DIR, accountKey);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('av-save-snapshot', async (event, accountKey, tag, payload) => {
  try {
    if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid snapshot payload' };
    const acctKey = sanitizeAccountKey(accountKey);
    const snapDir = path.join(BACKUP_DIR, acctKey, 'snapshots');
    if (!fs.existsSync(snapDir)) fs.mkdirSync(snapDir, { recursive: true });
    const safeTag = String(tag || 'snap').replace(/[^a-zA-Z0-9_-]/g, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(snapDir, `${safeTag}-${stamp}.json`);
    await fsp.writeFile(dest, JSON.stringify(payload, null, 2), 'utf8');
    // Retain up to 60 rolling snapshots per account
    const files = fs.readdirSync(snapDir).filter(f => f.endsWith('.json')).sort();
    while (files.length > 60) {
      try { fs.unlinkSync(path.join(snapDir, files.shift())); } catch (e) {}
    }
    return { ok: true, filePath: dest };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Get the account data folder.
ipcMain.handle(
  'av-folder',
  (event, accountKey) =>
    path.dirname(dataFileFor(accountKey))
);

// Open the account data folder.
ipcMain.handle(
  'av-open-folder',
  (event, accountKey) => {
    shell.openPath(
      path.dirname(dataFileFor(accountKey))
    );

    return true;
  }
);
// ── EXPORT BACKUP ─────────────────────────────────────────────────────
ipcMain.handle('av-export', async (event, payload) => {
  const now = new Date();

  const localDate =
    now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0');

  const { filePath } = await dialog.showSaveDialog({
    title: 'Export Anda Vyapar Backup',
    defaultPath: path.join(
      os.homedir(),
      'Desktop',
      `anda-vyapar-backup-${localDate}.json`
    ),
    filters: [
      { name: 'JSON Backup', extensions: ['json'] }
    ]
  });

  if (!filePath) {
    return { ok: false, cancelled: true };
  }

  fs.writeFileSync(
    filePath,
    JSON.stringify(payload, null, 2),
    'utf8'
  );

  return { ok: true, filePath };
});

// ── IMPORT BACKUP ─────────────────────────────────────────────────────
ipcMain.handle('av-import', async () => {
  const { filePaths } = await dialog.showOpenDialog({
    title: 'Import Anda Vyapar Backup',
    filters: [
      { name: 'JSON Backup', extensions: ['json'] }
    ],
    properties: ['openFile']
  });

  if (!filePaths || !filePaths[0]) {
    return { ok: false, cancelled: true };
  }

  try {
    const raw = fs.readFileSync(filePaths[0], 'utf8');

    return {
      ok: true,
      data: JSON.parse(raw)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ── PRINTING: NATIVE ELECTRON PIPELINE ─────────────────────────────────

// List installed printers.
ipcMain.handle('av-get-printers', async () => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return [];
    }

    const printers =
      await mainWindow.webContents.getPrintersAsync();

    return printers.map(p => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: !!p.isDefault,
      status:
        typeof p.status === 'number' ? p.status : null
    }));
  } catch (e) {
    return [];
  }
});

// Check physical printer readiness (and clear any leftover Anda Vyapar
// stuck spooler jobs without touching other applications' queues).
ipcMain.handle('av-check-printer-ready', async (event, printerName) => {
  try {
    return await printerSpooler.preparePrinterForPrint(printerName, {
      getPrinters: async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return [];
        return await mainWindow.webContents.getPrintersAsync();
      }
    });
  } catch (e) {
    return { ready: false, reason: e.message || 'Printer check failed', code: 'error' };
  }
});

// Persistent pre-warmed hidden print window for instant receipt printing.
let _sharedPrintWin = null;
let _printQueue = Promise.resolve();

function ensurePrintWindow() {
  if (_sharedPrintWin && !_sharedPrintWin.isDestroyed()) return _sharedPrintWin;
  _sharedPrintWin = new BrowserWindow({
    show: false,
    webPreferences: {
      offscreen: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  _sharedPrintWin.on('closed', () => { _sharedPrintWin = null; });
  return _sharedPrintWin;
}

function prewarmPrintWindow() {
  try {
    const win = ensurePrintWindow();
    if (win.webContents.getURL() === '') {
      win.loadURL('data:text/html;charset=utf-8,<html><body></body></html>').catch(() => {});
    }
  } catch (e) {}
}

function runSinglePrintAttempt(html, printerName, showDialog) {
  return new Promise(resolve => {
    const printWin = ensurePrintWindow();
    let completed = false;
    let printTimeout = null;

    const cleanupListeners = () => {
      try {
        if (!printWin.isDestroyed()) {
          printWin.webContents.removeListener('did-fail-load', onFailLoad);
          printWin.webContents.removeListener('did-finish-load', onFinishLoad);
        }
      } catch (e) {}
    };

    const finish = result => {
      if (completed) return;
      completed = true;
      if (printTimeout) {
        clearTimeout(printTimeout);
        printTimeout = null;
      }
      cleanupListeners();
      resolve(result);
    };

    const onFailLoad = () => {
      finish({ ok: false, error: 'Failed to render receipt' });
    };

    const onFinishLoad = async () => {
      const opts = {
        silent: !showDialog,
        printBackground: true,
        margins: { marginType: 'custom', top: 0, bottom: 0, left: 0, right: 0 }
      };

      try {
        const contentPx = await printWin.webContents.executeJavaScript('document.body.scrollHeight');
        const widthMatch = html.match(/html,body\{[^}]*width:([\d.]+)mm/);
        const widthMm = widthMatch ? parseFloat(widthMatch[1]) : 80;
        const contentMm = typeof contentPx === 'number' && contentPx > 0 ? contentPx * 25.4 / 96 : 150;
        const heightMm = Math.min(1500, Math.max(30, contentMm + 5));
        opts.pageSize = {
          width: Math.round(widthMm * 1000),
          height: Math.round(heightMm * 1000)
        };
      } catch (e) {
        // Keep printing even if content measurement fails.
      }

      if (printerName && !showDialog) {
        opts.deviceName = printerName;
      }

      try {
        printWin.webContents.print(opts, (success, reason) => {
          if (success) {
            finish({ ok: true });
          } else {
            finish({
              ok: false,
              error: reason || 'Print failed',
              cancelled: reason === 'cancelled'
            });
          }
        });
      } catch (e) {
        finish({ ok: false, error: e.message || 'Print failed' });
      }
    };

    printTimeout = setTimeout(() => {
      // Destroy wedged window so the next print gets a fresh renderer.
      try { if (!printWin.isDestroyed()) printWin.destroy(); } catch (e) {}
      finish({ ok: false, timedOut: true, error: 'Print timed out' });
    }, 10000);

    printWin.webContents.once('did-fail-load', onFailLoad);
    printWin.webContents.once('did-finish-load', onFinishLoad);
    printWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {
      finish({ ok: false, error: 'Failed to load receipt' });
    });
  });
}

// Render receipt HTML in the pre-warmed hidden window and print immediately
// ONLY when the printer is physically online/connected.
// Overlaps loading the HTML receipt in _sharedPrintWin with the printer
// readiness check so low-end laptops have zero sequential wait.
ipcMain.handle(
  'av-print-receipt',
  (event, html, printerName, showDialog) => {
    const task = _printQueue.then(async () => {
      if (showDialog) {
        const res = await runSinglePrintAttempt(html, printerName, true);
        if (res.ok || res.cancelled) return { ok: !!res.ok, cancelled: !!res.cancelled, verified: false };
        return { ok: false, interrupted: true, error: res.error || 'Printing interrupted' };
      }

      const printWin = ensurePrintWindow();
      const loadAndMeasurePromise = new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          try { if (!printWin.isDestroyed()) printWin.destroy(); } catch (e) {}
          resolve({ ok: false, timedOut: true, error: 'Print timed out' });
        }, 8000);
        const finish = r => { if (done) return; done = true; clearTimeout(t); resolve(r); };
        const onFail = () => finish({ ok: false, error: 'Failed to render receipt' });
        const onFinish = async () => {
          let pageSize = null;
          try {
            const contentPx = await printWin.webContents.executeJavaScript('document.body.scrollHeight');
            const widthMatch = html.match(/html,body\{[^}]*width:([\d.]+)mm/);
            const widthMm = widthMatch ? parseFloat(widthMatch[1]) : 80;
            const contentMm = typeof contentPx === 'number' && contentPx > 0 ? contentPx * 25.4 / 96 : 150;
            const heightMm = Math.min(1500, Math.max(30, contentMm + 5));
            pageSize = { width: Math.round(widthMm * 1000), height: Math.round(heightMm * 1000) };
          } catch (e) {}
          finish({ ok: true, pageSize });
        };
        printWin.webContents.once('did-fail-load', onFail);
        printWin.webContents.once('did-finish-load', onFinish);
        printWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {
          finish({ ok: false, error: 'Failed to load receipt' });
        });
      });

      const prepPromise = printerSpooler.preparePrinterFast(printerName, {
        getPrinters: async () => {
          if (!mainWindow || mainWindow.isDestroyed()) return [];
          return await mainWindow.webContents.getPrintersAsync();
        }
      });

      const [prep, loaded] = await Promise.all([prepPromise, loadAndMeasurePromise]);
      if (!prep || !prep.ready) {
        return { ok: false, unavailable: true, error: (prep && prep.reason) || 'Printer offline' };
      }
      if (!loaded || !loaded.ok) {
        return { ok: false, interrupted: true, timedOut: !!(loaded && loaded.timedOut), error: (loaded && loaded.error) || 'Print failed' };
      }

      const targetName = prep.printerName || printerName;
      const opts = {
        silent: true,
        printBackground: true,
        margins: { marginType: 'custom', top: 0, bottom: 0, left: 0, right: 0 }
      };
      if (loaded.pageSize) opts.pageSize = loaded.pageSize;
      if (targetName) opts.deviceName = targetName;

      return await new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          try { if (!printWin.isDestroyed()) printWin.destroy(); } catch (e) {}
          resolve({ ok: false, timedOut: true, interrupted: true, error: 'Print timed out' });
        }, 8000);
        try {
          printWin.webContents.print(opts, (success, reason) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            if (success) resolve({ ok: true, verified: true, sentToPrinter: true });
            else resolve({ ok: false, interrupted: true, cancelled: reason === 'cancelled', error: reason || 'Printing interrupted' });
          });
        } catch (e) {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve({ ok: false, interrupted: true, error: e.message || 'Printing interrupted' });
        }
      });
    });
    _printQueue = task.catch(() => {});
    return task;
  }
);

// ── WINDOW ────────────────────────────────────────────────────────────

let mainWindow;
let isQuitting = false;
let quitAfterFlush = false;

function createWindow() {
  isQuitting = false;
  quitAfterFlush = false;
  doDailyBackup();

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Anda Vyapar — Egg Business Manager',
    icon: path.join(__dirname, '..', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false,
    backgroundColor: '#FDF8F0'
  });

  mainWindow.loadFile(
    path.join(__dirname, '..', 'src', 'index.html')
  );

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
      prewarmPrintWindow();
      printerSpooler.prewarm();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Flush pending renderer saves before the window closes.
  let flushDone = false;
  let flushInProgress = false;
  let flushTimeout = null;

  mainWindow.on('close', event => {
    if (flushDone) return;

    // Prevent duplicate close handlers while a flush is underway.
    event.preventDefault();

    if (flushInProgress) return;
    flushInProgress = true;

    const win = mainWindow;

    const proceed = async () => {
      if (flushDone) return;
      flushDone = true;

      if (flushTimeout) {
        clearTimeout(flushTimeout);
        flushTimeout = null;
      }

      if (_activeSavePromises.size > 0) {
        try {
          await Promise.race([
            Promise.allSettled(Array.from(_activeSavePromises)),
            new Promise(r => setTimeout(r, 4000))
          ]);
        } catch (e) {}
      }

      if (_sharedPrintWin && !_sharedPrintWin.isDestroyed()) {
        try { _sharedPrintWin.destroy(); } catch (e) {}
      }
      if (win && !win.isDestroyed()) {
        win.close();
      }
    };

    ipcMain.once('av-flush-done', proceed);

    if (win && !win.isDestroyed()) {
      win.webContents.send('av-flush-before-close');
    }

    // Safety net if the renderer does not acknowledge the flush.
    flushTimeout = setTimeout(proceed, 6000);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;

    // On macOS, Command+Q should quit the application after
    // the pending save has been flushed.
    if (quitAfterFlush) {
      quitAfterFlush = false;
      app.quit();
    }
  });
}
// ── APP LIFECYCLE ─────────────────────────────────────────────────────

// Focus existing window if a second instance is launched.
app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// Build the native macOS menu.
app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  // Also run daily backup periodically while app stays open across days.
  setInterval(() => { try { doDailyBackup(); } catch (e) {} }, 60 * 60 * 1000);
  if (process.platform === 'darwin') {
    const menu = Menu.buildFromTemplate([
      {
        label: app.name || 'Anda Vyapar',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          {
            label: 'Quit Anda Vyapar',
            accelerator: 'Command+Q',
            click: () => {
              // Do not quit immediately: allow the renderer's
              // pending local save to finish first.
              if (isQuitting) return;

              isQuitting = true;
              quitAfterFlush = true;

              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.close();
              } else {
                app.quit();
              }
            }
          }
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' }
        ]
      },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'close' }
        ]
      }
    ]);

    Menu.setApplicationMenu(menu);
  }

  createWindow();
});

// On Windows and Linux, close the app when all windows close.
// macOS normally keeps the app running when its last window closes.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Clicking the Dock icon reopens the window on macOS.
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Ensure the app's quitting state is tracked and SQLite WAL is closed cleanly.
app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  try { printerSpooler.killPsWorker(); } catch (e) {}
  try { sqliteStore.closeAllDbs(); } catch (e) {}
});
