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

    if (!fs.existsSync(dest)) {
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

// ── IPC HANDLERS ──────────────────────────────────────────────────────

// Public runtime configuration.
ipcMain.handle('av-config', () => ({
  supabaseUrl: ENV.SUPABASE_URL || '',
  supabasePublishableKey:
    ENV.SUPABASE_PUBLISHABLE_KEY || ''
}));

// Load account data.
ipcMain.handle('av-load', async (event, accountKey) => {
  try {
    const file = dataFileFor(accountKey);

    if (fs.existsSync(file)) {
      const raw = await fsp.readFile(file, 'utf8');

      return {
        ok: true,
        data: JSON.parse(raw),
        folder: path.dirname(file)
      };
    }

    return {
      ok: true,
      data: null,
      folder: path.dirname(file)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Save account data using a worker thread.
function saveViaWorker(filePath, payload) {
  return new Promise((resolve, reject) => {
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
}

ipcMain.handle(
  'av-save',
  async (event, payload, accountKey) => {
    try {
      await saveViaWorker(
        dataFileFor(accountKey),
        payload
      );

      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
);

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

// Render receipt HTML in a hidden window and print it.
ipcMain.handle(
  'av-print-receipt',
  async (event, html, printerName, showDialog) => {
    return new Promise(resolve => {
      const printWin = new BrowserWindow({
        show: false,
        webPreferences: {
          offscreen: false,
          contextIsolation: true,
          nodeIntegration: false
        }
      });

      let completed = false;
      let printTimeout = null;

      const finish = result => {
        if (completed) return;
        completed = true;
        if (printTimeout) {
          clearTimeout(printTimeout);
          printTimeout = null;
        }

        if (!printWin.isDestroyed()) {
          printWin.close();
        }

        resolve(result);
      };

      printTimeout = setTimeout(() => {
        finish({
          ok: false,
          error: 'Print timed out'
        });
      }, 30000);

      printWin.webContents.once(
        'did-fail-load',
        () => {
          finish({
            ok: false,
            error: 'Failed to render receipt'
          });
        }
      );

      printWin.webContents.once(
        'did-finish-load',
        async () => {
          const opts = {
            silent: !showDialog,
            printBackground: true,
            margins: {
              marginType: 'custom',
              top: 0,
              bottom: 0,
              left: 0,
              right: 0
            }
          };

          try {
            const contentPx =
              await printWin.webContents.executeJavaScript(
                'document.body.scrollHeight'
              );

            const widthMatch = html.match(
              /html,body\{[^}]*width:([\d.]+)mm/
            );

            const widthMm = widthMatch
              ? parseFloat(widthMatch[1])
              : 80;

            const contentMm =
              typeof contentPx === 'number' && contentPx > 0
                ? contentPx * 25.4 / 96
                : 150;

            const heightMm = Math.min(
              1500,
              Math.max(30, contentMm + 5)
            );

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
            printWin.webContents.print(
              opts,
              (success, reason) => {
                if (success) {
                  finish({ ok: true });
                } else {
                  finish({
                    ok: false,
                    error: reason || 'Print failed',
                    cancelled: reason === 'cancelled'
                  });
                }
              }
            );
          } catch (e) {
            finish({
              ok: false,
              error: e.message || 'Print failed'
            });
          }
        }
      );

      printWin.loadURL(
        'data:text/html;charset=utf-8,' +
        encodeURIComponent(html)
      );
    });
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

    const proceed = () => {
      if (flushDone) return;
      flushDone = true;

      if (flushTimeout) {
        clearTimeout(flushTimeout);
        flushTimeout = null;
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
    flushTimeout = setTimeout(proceed, 1500);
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

// Build the native macOS menu.
app.whenReady().then(() => {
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

// Ensure the app's quitting state is tracked.
app.on('before-quit', () => {
  isQuitting = true;
});
