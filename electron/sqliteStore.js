/* ============================================================
   TRANSACTIONAL SQLITE STORE (Electron Main Process)
   - journal_mode = WAL
   - synchronous = FULL
   - foreign_keys = ON
   - busy_timeout = 5000
   - Versioned schema migrations
   - Non-destructive, verified JSON-to-SQLite migration
   - Unexpiring unsynced deletion tombstones & persistent outbox
   - Unexpected record-loss guard (distinguishes tombstones vs loss)
   - Consistent online SQLite .backup() & JSON rollback export
   ============================================================ */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const CURRENT_SCHEMA_VERSION = 1;
const openDbs = new Map(); // accountKey -> Database

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sanitizeAccountKey(key) {
  const k = String(key || 'guest').replace(/[^a-zA-Z0-9_-]/g, '');
  return k || 'guest';
}

function dbPathFor(accountsDir, accountKey) {
  const dir = path.join(accountsDir, sanitizeAccountKey(accountKey));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'anda.db');
}

function initSchema(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const integrity = db.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok') {
    throw new Error('SQLite integrity_check failed: ' + integrity);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
  const currentVer = (applied && applied.v) ? applied.v : 0;

  if (currentVer < 1) {
    const migrateV1 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS shop_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          addr TEXT NOT NULL DEFAULT '',
          auto_print INTEGER NOT NULL DEFAULT 1,
          paper_width TEXT NOT NULL DEFAULT '80',
          printable_width_mm REAL,
          print_left_margin_mm REAL,
          show_print_dialog INTEGER NOT NULL DEFAULT 0,
          selected_printer TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS rates (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          box REAL,
          tray REAL,
          piece REAL
        );
        CREATE TABLE IF NOT EXISTS stock (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          eggs INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS orders (
          id INTEGER PRIMARY KEY,
          cname TEXT NOT NULL,
          cphone TEXT NOT NULL DEFAULT '',
          total_eggs INTEGER NOT NULL DEFAULT 0,
          total_amt REAL NOT NULL DEFAULT 0,
          boxes INTEGER NOT NULL DEFAULT 0,
          trays INTEGER NOT NULL DEFAULT 0,
          pieces INTEGER NOT NULL DEFAULT 0,
          paid INTEGER NOT NULL DEFAULT 1,
          is_udhar INTEGER NOT NULL DEFAULT 0,
          payment_mode TEXT NOT NULL DEFAULT 'cash',
          cash_amt REAL NOT NULL DEFAULT 0,
          online_amt REAL NOT NULL DEFAULT 0,
          udhar_amt REAL NOT NULL DEFAULT 0,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL,
          edit_history_json TEXT
        );
        CREATE TABLE IF NOT EXISTS order_items (
          id INTEGER NOT NULL,
          order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          qty INTEGER NOT NULL,
          eggs INTEGER NOT NULL,
          ur REAL NOT NULL,
          amt REAL NOT NULL,
          PRIMARY KEY (order_id, id)
        );
        CREATE TABLE IF NOT EXISTS party_sales (
          id INTEGER PRIMARY KEY,
          party_name TEXT NOT NULL,
          phone TEXT NOT NULL DEFAULT '',
          vehicle_no TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL,
          qty INTEGER NOT NULL,
          rate_per_egg REAL NOT NULL,
          rate_unit TEXT,
          entered_rate REAL,
          eggs INTEGER NOT NULL,
          boxes INTEGER NOT NULL DEFAULT 0,
          trays INTEGER NOT NULL DEFAULT 0,
          pieces INTEGER NOT NULL DEFAULT 0,
          total_amt REAL NOT NULL,
          payment_mode TEXT NOT NULL DEFAULT 'cash',
          cash_amt REAL NOT NULL DEFAULT 0,
          online_amt REAL NOT NULL DEFAULT 0,
          udhar_amt REAL NOT NULL DEFAULT 0,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS udhar_accounts (
          customer_name TEXT PRIMARY KEY,
          total REAL NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS udhar_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_name TEXT NOT NULL REFERENCES udhar_accounts(customer_name) ON DELETE CASCADE,
          order_id INTEGER,
          party_sale_id INTEGER,
          amt REAL NOT NULL,
          item_desc TEXT NOT NULL DEFAULT '',
          boxes INTEGER NOT NULL DEFAULT 0,
          trays INTEGER NOT NULL DEFAULT 0,
          pieces INTEGER NOT NULL DEFAULT 0,
          total_eggs INTEGER NOT NULL DEFAULT 0,
          ts TEXT NOT NULL,
          settled INTEGER NOT NULL DEFAULT 0,
          cloud_id TEXT
        );
        CREATE TABLE IF NOT EXISTS udhar_settlements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_name TEXT NOT NULL REFERENCES udhar_accounts(customer_name) ON DELETE CASCADE,
          amt REAL NOT NULL,
          payment_mode TEXT NOT NULL DEFAULT 'cash',
          cash_amt REAL NOT NULL DEFAULT 0,
          online_amt REAL NOT NULL DEFAULT 0,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL DEFAULT '',
          cloud_id TEXT
        );
        CREATE TABLE IF NOT EXISTS stock_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL,
          boxes INTEGER NOT NULL DEFAULT 0,
          trays INTEGER NOT NULL DEFAULT 0,
          pieces INTEGER NOT NULL DEFAULT 0,
          note TEXT NOT NULL DEFAULT '',
          cloud_id TEXT
        );
        CREATE TABLE IF NOT EXISTS suppliers (
          name TEXT PRIMARY KEY,
          phone TEXT NOT NULL DEFAULT '',
          total_owed REAL NOT NULL DEFAULT 0,
          total_boxes_bought REAL NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS supplier_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          supplier_name TEXT NOT NULL REFERENCES suppliers(name) ON DELETE CASCADE,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL,
          qty INTEGER NOT NULL,
          rate_per_egg REAL NOT NULL,
          amt REAL NOT NULL,
          orig_amt REAL,
          is_credit INTEGER NOT NULL DEFAULT 0,
          paid INTEGER NOT NULL DEFAULT 0,
          boxes REAL NOT NULL DEFAULT 0,
          cloud_id TEXT
        );
        CREATE TABLE IF NOT EXISTS supplier_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          supplier_name TEXT NOT NULL REFERENCES suppliers(name) ON DELETE CASCADE,
          ts TEXT NOT NULL,
          iso_date TEXT NOT NULL DEFAULT '',
          amt REAL NOT NULL,
          mode TEXT NOT NULL DEFAULT 'cash'
        );
        CREATE TABLE IF NOT EXISTS sync_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          op_type TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT,
          payload_json TEXT,
          created_at INTEGER NOT NULL,
          acked_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS sync_tombstones (
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          deleted_at INTEGER NOT NULL,
          synced_at INTEGER,
          PRIMARY KEY (entity_type, entity_id)
        );
      `);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(1, Date.now());
    });
    migrateV1();
  }

  if (currentVer < 2) {
    const migrateV2 = db.transaction(() => {
      const cols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
      if (!cols.includes('sync_uid')) db.exec('ALTER TABLE orders ADD COLUMN sync_uid TEXT;');
      if (!cols.includes('created_at_iso')) db.exec('ALTER TABLE orders ADD COLUMN created_at_iso TEXT;');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(2, Date.now());
    });
    migrateV2();
  }
}

function getDb(accountsDir, accountKey) {
  const k = sanitizeAccountKey(accountKey);
  if (openDbs.has(k)) {
    const existing = openDbs.get(k);
    if (existing && existing.open) return existing;
    openDbs.delete(k);
  }
  const dbFile = dbPathFor(accountsDir, k);
  const db = new Database(dbFile);
  initSchema(db);
  openDbs.set(k, db);
  return db;
}

function closeDb(accountKey) {
  const k = sanitizeAccountKey(accountKey);
  const db = openDbs.get(k);
  if (db) {
    try { if (db.open) db.close(); } catch (e) {}
    openDbs.delete(k);
  }
}

function closeAllDbs() {
  for (const k of Array.from(openDbs.keys())) closeDb(k);
}

function writePayloadToDbTx(db, payload, opts = {}) {
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  setMeta.run('counter', String(safeNum(payload.counter)));
  setMeta.run('lang', String(payload.lang || 'en'));
  setMeta.run('formatVersion', String(payload.formatVersion || 1));
  setMeta.run('updated_at', String(Date.now()));

  const s = payload.shop || {};
  db.prepare(`
    INSERT OR REPLACE INTO shop_settings
      (id, name, phone, addr, auto_print, paper_width, printable_width_mm, print_left_margin_mm, show_print_dialog, selected_printer)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(s.name || ''),
    String(s.phone || ''),
    String(s.addr || ''),
    s.autoPrint === false ? 0 : 1,
    String(s.paperWidth || '80'),
    s.printableWidthMm != null ? Number(s.printableWidthMm) : null,
    s.printLeftMarginMm != null ? Number(s.printLeftMarginMm) : null,
    s.showPrintDialog ? 1 : 0,
    String(s.selectedPrinter || '')
  );

  const r = payload.rates || {};
  db.prepare('INSERT OR REPLACE INTO rates (id, box, tray, piece) VALUES (1, ?, ?, ?)').run(
    r.box != null ? Number(r.box) : null,
    r.tray != null ? Number(r.tray) : null,
    r.piece != null ? Number(r.piece) : null
  );

  const stk = payload.stock || {};
  db.prepare('INSERT OR REPLACE INTO stock (id, eggs) VALUES (1, ?)').run(Math.max(0, Math.round(safeNum(stk.eggs))));

  // Replace business rows atomically inside the caller's BEGIN IMMEDIATE transaction
  db.exec(`
    DELETE FROM order_items;
    DELETE FROM orders;
    DELETE FROM party_sales;
    DELETE FROM udhar_entries;
    DELETE FROM udhar_settlements;
    DELETE FROM udhar_accounts;
    DELETE FROM stock_log;
    DELETE FROM supplier_entries;
    DELETE FROM supplier_payments;
    DELETE FROM suppliers;
  `);

  const insOrd = db.prepare(`
    INSERT INTO orders (id, cname, cphone, total_eggs, total_amt, boxes, trays, pieces, paid, is_udhar, payment_mode, cash_amt, online_amt, udhar_amt, ts, iso_date, edit_history_json, sync_uid, created_at_iso)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insItem = db.prepare(`
    INSERT INTO order_items (id, order_id, type, qty, eggs, ur, amt)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const ordersArr = Array.isArray(payload.orders) ? payload.orders : [];
  for (const o of ordersArr) {
    if (!o || typeof o !== 'object') continue;
    insOrd.run(
      safeNum(o.id),
      String(o.cname || 'Walk-in'),
      String(o.cphone || ''),
      Math.round(safeNum(o.totalEggs)),
      safeNum(o.totalAmt),
      Math.round(safeNum(o.boxes)),
      Math.round(safeNum(o.trays)),
      Math.round(safeNum(o.pieces)),
      o.paid ? 1 : 0,
      o.isUdhar ? 1 : 0,
      String(o.paymentMode || (o.isUdhar ? 'udhar' : 'cash')),
      safeNum(o.cashAmt),
      safeNum(o.onlineAmt),
      safeNum(o.udharAmt),
      String(o.ts || ''),
      String(o.isoDate || ''),
      Array.isArray(o.editHistory) ? JSON.stringify(o.editHistory) : null,
      o.syncUid ? String(o.syncUid) : null,
      o.createdAtIso ? String(o.createdAtIso) : null
    );
    const items = Array.isArray(o.items) ? o.items : [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      if (!it) continue;
      insItem.run(
        safeNum(it.id) || (idx + 1),
        safeNum(o.id),
        String(it.type || 'piece'),
        Math.round(safeNum(it.qty)),
        Math.round(safeNum(it.eggs)),
        safeNum(it.ur),
        safeNum(it.amt)
      );
    }
  }

  const insPs = db.prepare(`
    INSERT INTO party_sales (id, party_name, phone, vehicle_no, type, qty, rate_per_egg, rate_unit, entered_rate, eggs, boxes, trays, pieces, total_amt, payment_mode, cash_amt, online_amt, udhar_amt, ts, iso_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const ps of (Array.isArray(payload.partySales) ? payload.partySales : [])) {
    if (!ps || typeof ps !== 'object') continue;
    insPs.run(
      safeNum(ps.id),
      String(ps.partyName || 'Party'),
      String(ps.phone || ''),
      String(ps.vehicleNo || ''),
      String(ps.type || 'box'),
      Math.round(safeNum(ps.qty)),
      safeNum(ps.ratePerEgg),
      ps.rateUnit ? String(ps.rateUnit) : null,
      ps.enteredRate != null ? safeNum(ps.enteredRate) : null,
      Math.round(safeNum(ps.eggs)),
      Math.round(safeNum(ps.boxes)),
      Math.round(safeNum(ps.trays)),
      Math.round(safeNum(ps.pieces)),
      safeNum(ps.totalAmt),
      String(ps.paymentMode || 'cash'),
      safeNum(ps.cashAmt),
      safeNum(ps.onlineAmt),
      safeNum(ps.udharAmt),
      String(ps.ts || ''),
      String(ps.isoDate || '')
    );
  }

  const insUAcct = db.prepare('INSERT INTO udhar_accounts (customer_name, total) VALUES (?, ?)');
  const insUEnt = db.prepare(`
    INSERT INTO udhar_entries (customer_name, order_id, party_sale_id, amt, item_desc, boxes, trays, pieces, total_eggs, ts, settled, cloud_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insUSet = db.prepare(`
    INSERT INTO udhar_settlements (customer_name, amt, payment_mode, cash_amt, online_amt, ts, iso_date, cloud_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const udharObj = (payload.udhar && typeof payload.udhar === 'object') ? payload.udhar : {};
  for (const name of Object.keys(udharObj)) {
    const u = udharObj[name] || {};
    insUAcct.run(name, safeNum(u.total));
    for (const e of (Array.isArray(u.entries) ? u.entries : [])) {
      insUEnt.run(
        name,
        e.orderId != null ? safeNum(e.orderId) : null,
        e.partySaleId != null ? safeNum(e.partySaleId) : null,
        safeNum(e.amt),
        String(e.itemDesc || ''),
        Math.round(safeNum(e.boxes)),
        Math.round(safeNum(e.trays)),
        Math.round(safeNum(e.pieces)),
        Math.round(safeNum(e.totalEggs)),
        String(e.ts || ''),
        e.settled ? 1 : 0,
        e._cloudId ? String(e._cloudId) : null
      );
    }
    for (const st of (Array.isArray(u.settlements) ? u.settlements : [])) {
      insUSet.run(
        name,
        safeNum(st.amt),
        String(st.paymentMode || 'cash'),
        safeNum(st.cashAmt),
        safeNum(st.onlineAmt),
        String(st.ts || ''),
        String(st.isoDate || ''),
        st._cloudId ? String(st._cloudId) : null
      );
    }
  }

  const insLog = db.prepare(`
    INSERT INTO stock_log (ts, iso_date, type, boxes, trays, pieces, note, cloud_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const l of (Array.isArray(payload.stockLog) ? payload.stockLog : [])) {
    if (!l) continue;
    insLog.run(
      String(l.ts || ''),
      String(l.isoDate || ''),
      String(l.type || 'IN'),
      Math.round(safeNum(l.boxes)),
      Math.round(safeNum(l.trays)),
      Math.round(safeNum(l.pieces)),
      String(l.note || ''),
      l._cloudId ? String(l._cloudId) : null
    );
  }

  const insSup = db.prepare('INSERT INTO suppliers (name, phone, total_owed, total_boxes_bought) VALUES (?, ?, ?, ?)');
  const insSupEnt = db.prepare(`
    INSERT INTO supplier_entries (supplier_name, ts, iso_date, type, qty, rate_per_egg, amt, orig_amt, is_credit, paid, boxes, cloud_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insSupPay = db.prepare(`
    INSERT INTO supplier_payments (supplier_name, ts, iso_date, amt, mode)
    VALUES (?, ?, ?, ?, ?)
  `);
  const clObj = (payload.custLedger && typeof payload.custLedger === 'object') ? payload.custLedger : {};
  for (const name of Object.keys(clObj)) {
    const c = clObj[name] || {};
    insSup.run(name, String(c.phone || ''), safeNum(c.totalOwed), safeNum(c.totalBoxesBought));
    for (const e of (Array.isArray(c.entries) ? c.entries : [])) {
      insSupEnt.run(
        name,
        String(e.ts || ''),
        String(e.isoDate || ''),
        String(e.type || 'box'),
        Math.round(safeNum(e.qty)),
        safeNum(e.ratePerEgg),
        safeNum(e.amt),
        e.origAmt != null ? safeNum(e.origAmt) : null,
        e.isCredit ? 1 : 0,
        e.paid ? 1 : 0,
        safeNum(e.boxes),
        e._cloudId ? String(e._cloudId) : null
      );
    }
    for (const p of (Array.isArray(c.payments) ? c.payments : [])) {
      insSupPay.run(name, String(p.ts || ''), String(p.isoDate || ''), safeNum(p.amt), String(p.mode || 'cash'));
    }
  }
}

function readPayloadFromDb(db, accountKey) {
  const getMeta = (k, defVal) => {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(k);
    return row ? row.value : defVal;
  };
  const sRow = db.prepare('SELECT * FROM shop_settings WHERE id = 1').get();
  const rRow = db.prepare('SELECT * FROM rates WHERE id = 1').get();
  const stkRow = db.prepare('SELECT * FROM stock WHERE id = 1').get();

  const shop = sRow ? {
    name: sRow.name,
    phone: sRow.phone,
    addr: sRow.addr,
    autoPrint: sRow.auto_print !== 0,
    paperWidth: sRow.paper_width || '80',
    ...(sRow.printable_width_mm != null ? { printableWidthMm: sRow.printable_width_mm } : {}),
    ...(sRow.print_left_margin_mm != null ? { printLeftMarginMm: sRow.print_left_margin_mm } : {}),
    showPrintDialog: !!sRow.show_print_dialog,
    selectedPrinter: sRow.selected_printer || ''
  } : { name: '', phone: '', addr: '', paperWidth: '80' };

  const rates = rRow
    ? { box: rRow.box, tray: rRow.tray, piece: rRow.piece }
    : { piece: null, tray: null, box: null };

  const stock = { eggs: stkRow ? stkRow.eggs : 0 };

  const itemsByOrder = new Map();
  for (const it of db.prepare('SELECT * FROM order_items ORDER BY order_id ASC, id ASC').all()) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push({
      id: it.id, type: it.type, qty: it.qty, eggs: it.eggs, ur: it.ur, amt: it.amt
    });
  }

  const orders = db.prepare('SELECT * FROM orders ORDER BY id DESC').all().map(o => {
    const obj = {
      id: o.id, cname: o.cname, cphone: o.cphone,
      items: itemsByOrder.get(o.id) || [],
      totalEggs: o.total_eggs, totalAmt: o.total_amt,
      boxes: o.boxes, trays: o.trays, pieces: o.pieces,
      paid: !!o.paid, isUdhar: !!o.is_udhar,
      paymentMode: o.payment_mode, cashAmt: o.cash_amt, onlineAmt: o.online_amt, udharAmt: o.udhar_amt,
      ts: o.ts, isoDate: o.iso_date
    };
    if (o.sync_uid) obj.syncUid = o.sync_uid;
    if (o.created_at_iso) obj.createdAtIso = o.created_at_iso;
    if (o.edit_history_json) {
      try { obj.editHistory = JSON.parse(o.edit_history_json); } catch (e) {}
    }
    return obj;
  });

  const partySales = db.prepare('SELECT * FROM party_sales ORDER BY id DESC').all().map(ps => {
    const obj = {
      id: ps.id, partyName: ps.party_name, phone: ps.phone, vehicleNo: ps.vehicle_no,
      type: ps.type, qty: ps.qty, ratePerEgg: ps.rate_per_egg,
      eggs: ps.eggs, boxes: ps.boxes, trays: ps.trays, pieces: ps.pieces,
      totalAmt: ps.total_amt, paymentMode: ps.payment_mode,
      cashAmt: ps.cash_amt, onlineAmt: ps.online_amt, udharAmt: ps.udhar_amt,
      ts: ps.ts, isoDate: ps.iso_date
    };
    if (ps.rate_unit) obj.rateUnit = ps.rate_unit;
    if (ps.entered_rate != null) obj.enteredRate = ps.entered_rate;
    return obj;
  });

  const udhar = {};
  for (const ua of db.prepare('SELECT * FROM udhar_accounts').all()) {
    udhar[ua.customer_name] = { entries: [], settlements: [], total: ua.total };
  }
  for (const e of db.prepare('SELECT * FROM udhar_entries ORDER BY id ASC').all()) {
    if (!udhar[e.customer_name]) udhar[e.customer_name] = { entries: [], settlements: [], total: 0 };
    const ent = {
      orderId: e.order_id, partySaleId: e.party_sale_id, amt: e.amt,
      itemDesc: e.item_desc, boxes: e.boxes, trays: e.trays, pieces: e.pieces,
      totalEggs: e.total_eggs, ts: e.ts, settled: !!e.settled
    };
    if (e.cloud_id) ent._cloudId = e.cloud_id;
    udhar[e.customer_name].entries.push(ent);
  }
  for (const st of db.prepare('SELECT * FROM udhar_settlements ORDER BY id ASC').all()) {
    if (!udhar[st.customer_name]) udhar[st.customer_name] = { entries: [], settlements: [], total: 0 };
    const sObj = {
      amt: st.amt, paymentMode: st.payment_mode, cashAmt: st.cash_amt,
      onlineAmt: st.online_amt, ts: st.ts, isoDate: st.iso_date
    };
    if (st.cloud_id) sObj._cloudId = st.cloud_id;
    udhar[st.customer_name].settlements.push(sObj);
  }

  const stockLog = db.prepare('SELECT * FROM stock_log ORDER BY id ASC').all().map(l => {
    const obj = { ts: l.ts, isoDate: l.iso_date, type: l.type, boxes: l.boxes, trays: l.trays, pieces: l.pieces, note: l.note };
    if (l.cloud_id) obj._cloudId = l.cloud_id;
    return obj;
  });

  const custLedger = {};
  for (const s of db.prepare('SELECT * FROM suppliers').all()) {
    custLedger[s.name] = { phone: s.phone, entries: [], payments: [], totalOwed: s.total_owed, totalBoxesBought: s.total_boxes_bought };
  }
  for (const e of db.prepare('SELECT * FROM supplier_entries ORDER BY id ASC').all()) {
    if (!custLedger[e.supplier_name]) custLedger[e.supplier_name] = { phone: '', entries: [], payments: [], totalOwed: 0, totalBoxesBought: 0 };
    const obj = {
      ts: e.ts, isoDate: e.iso_date, type: e.type, qty: e.qty, ratePerEgg: e.rate_per_egg,
      amt: e.amt, isCredit: !!e.is_credit, paid: !!e.paid, boxes: e.boxes
    };
    if (e.orig_amt != null) obj.origAmt = e.orig_amt;
    if (e.cloud_id) obj._cloudId = e.cloud_id;
    custLedger[e.supplier_name].entries.push(obj);
  }
  for (const p of db.prepare('SELECT * FROM supplier_payments ORDER BY id ASC').all()) {
    if (!custLedger[p.supplier_name]) custLedger[p.supplier_name] = { phone: '', entries: [], payments: [], totalOwed: 0, totalBoxesBought: 0 };
    custLedger[p.supplier_name].payments.push({ ts: p.ts, isoDate: p.iso_date, amt: p.amt, mode: p.mode });
  }

  const outboxRow = db.prepare('SELECT COUNT(*) AS c FROM sync_outbox WHERE acked_at IS NULL').get();
  const lastSyncRow = db.prepare("SELECT value FROM meta WHERE key = 'last_verified_sync_at'").get();
  const counter = parseInt(getMeta('counter', '0'), 10) || orders.length;
  const lang = getMeta('lang', 'en');
  return {
    formatVersion: 1,
    accountKey: sanitizeAccountKey(accountKey),
    rates, orders, counter, udhar, shop, stock, stockLog, custLedger, partySales, lang,
    _pendingOutboxCount: outboxRow ? outboxRow.c : 0,
    _lastVerifiedSyncAt: lastSyncRow ? parseInt(lastSyncRow.value, 10) : null,
    ts: Date.now()
  };
}

// Non-destructive, verified JSON -> SQLite migration.
// Never modifies or deletes original data.json; retains immutable archive.
function migrateFromJsonIfNeeded(accountsDir, backupDir, accountKey) {
  const k = sanitizeAccountKey(accountKey);
  const db = getDb(accountsDir, k);
  const migratedRow = db.prepare("SELECT value FROM meta WHERE key = 'migrated_from_json_at'").get();
  if (migratedRow && migratedRow.value) {
    return { migrated: false, alreadyMigrated: true };
  }

  const acctDir = path.join(accountsDir, k);
  const jsonCandidates = [path.join(acctDir, 'data.json'), path.join(acctDir, 'data.json.bak')];
  let jsonPayload = null;
  let sourcePath = null;
  for (const p of jsonCandidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonPayload = parsed;
        sourcePath = p;
        break;
      }
    } catch (e) {}
  }

  if (!jsonPayload) {
    // Fresh account with no prior JSON data
    return { migrated: false, empty: true };
  }

  // Create immutable pre-migration archive copy
  const archivePath = path.join(acctDir, 'data.json.pre-sqlite-archive');
  if (!fs.existsSync(archivePath)) {
    fs.copyFileSync(sourcePath, archivePath);
  }
  if (backupDir) {
    const bDir = path.join(backupDir, k);
    if (!fs.existsSync(bDir)) fs.mkdirSync(bDir, { recursive: true });
    const bDest = path.join(bDir, `pre-sqlite-migration-${Date.now()}.json`);
    fs.copyFileSync(sourcePath, bDest);
  }

  const expOrders = Array.isArray(jsonPayload.orders) ? jsonPayload.orders.length : 0;
  const expOrderSum = (Array.isArray(jsonPayload.orders) ? jsonPayload.orders : []).reduce((s, o) => s + safeNum(o && o.totalAmt), 0);
  const expPs = Array.isArray(jsonPayload.partySales) ? jsonPayload.partySales.length : 0;
  const expStock = Math.max(0, Math.round(safeNum(jsonPayload.stock && jsonPayload.stock.eggs)));
  const expUdharAccts = jsonPayload.udhar && typeof jsonPayload.udhar === 'object' ? Object.keys(jsonPayload.udhar).length : 0;
  const expUdharSum = jsonPayload.udhar && typeof jsonPayload.udhar === 'object'
    ? Object.values(jsonPayload.udhar).reduce((s, u) => s + safeNum(u && u.total), 0) : 0;
  const expSups = jsonPayload.custLedger && typeof jsonPayload.custLedger === 'object' ? Object.keys(jsonPayload.custLedger).length : 0;

  const migrateTx = db.transaction(() => {
    writePayloadToDbTx(db, jsonPayload);

    // Mandatory verification before commit
    const gotOrd = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(total_amt), 0) AS s FROM orders').get();
    const gotPs = db.prepare('SELECT COUNT(*) AS c FROM party_sales').get();
    const gotStk = db.prepare('SELECT eggs FROM stock WHERE id = 1').get();
    const gotU = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(total), 0) AS s FROM udhar_accounts').get();
    const gotSup = db.prepare('SELECT COUNT(*) AS c FROM suppliers').get();

    if (gotOrd.c !== expOrders) throw new Error(`Migration verification failed: order count ${gotOrd.c} !== ${expOrders}`);
    if (Math.abs(gotOrd.s - expOrderSum) > 0.05) throw new Error(`Migration verification failed: order sum ${gotOrd.s} !== ${expOrderSum}`);
    if (gotPs.c !== expPs) throw new Error(`Migration verification failed: partySales count ${gotPs.c} !== ${expPs}`);
    if ((gotStk ? gotStk.eggs : 0) !== expStock) throw new Error(`Migration verification failed: stock ${gotStk ? gotStk.eggs : 0} !== ${expStock}`);
    if (gotU.c !== expUdharAccts) throw new Error(`Migration verification failed: udhar accounts ${gotU.c} !== ${expUdharAccts}`);
    if (Math.abs(gotU.s - expUdharSum) > 0.05) throw new Error(`Migration verification failed: udhar sum ${gotU.s} !== ${expUdharSum}`);
    if (gotSup.c !== expSups) throw new Error(`Migration verification failed: suppliers ${gotSup.c} !== ${expSups}`);

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_from_json_at', ?)").run(String(Date.now()));
  });

  migrateTx.immediate();
  return {
    migrated: true,
    sourcePath,
    counts: { orders: expOrders, partySales: expPs, udharAccounts: expUdharAccts, suppliers: expSups, stockEggs: expStock }
  };
}

function saveOrderFastTx(db, fast) {
  const o = fast && fast.order;
  if (!o || typeof o !== 'object') return false;
  const hasBase = db.prepare("SELECT 1 FROM meta WHERE key = 'updated_at'").get();
  if (!hasBase) return false;

  const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  setMeta.run('counter', String(safeNum(fast.counter)));
  setMeta.run('updated_at', String(Date.now()));
  if (fast.lang) setMeta.run('lang', String(fast.lang));

  db.prepare('UPDATE stock SET eggs = ? WHERE id = 1').run(Math.max(0, Math.round(safeNum(fast.stockEggs))));

  db.prepare(`
    INSERT OR REPLACE INTO orders
      (id, cname, cphone, total_eggs, total_amt, boxes, trays, pieces, paid, is_udhar, payment_mode, cash_amt, online_amt, udhar_amt, ts, iso_date, edit_history_json, sync_uid, created_at_iso)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    safeNum(o.id),
    String(o.cname || 'Walk-in'),
    String(o.cphone || ''),
    Math.round(safeNum(o.totalEggs)),
    safeNum(o.totalAmt),
    Math.round(safeNum(o.boxes)),
    Math.round(safeNum(o.trays)),
    Math.round(safeNum(o.pieces)),
    o.paid ? 1 : 0,
    o.isUdhar ? 1 : 0,
    String(o.paymentMode || (o.isUdhar ? 'udhar' : 'cash')),
    safeNum(o.cashAmt),
    safeNum(o.onlineAmt),
    safeNum(o.udharAmt),
    String(o.ts || ''),
    String(o.isoDate || ''),
    Array.isArray(o.editHistory) ? JSON.stringify(o.editHistory) : null,
    o.syncUid ? String(o.syncUid) : null,
    o.createdAtIso ? String(o.createdAtIso) : null
  );

  db.prepare('DELETE FROM order_items WHERE order_id = ?').run(safeNum(o.id));
  const insItem = db.prepare('INSERT INTO order_items (id, order_id, type, qty, eggs, ur, amt) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const items = Array.isArray(o.items) ? o.items : [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (!it) continue;
    insItem.run(safeNum(it.id) || (idx + 1), safeNum(o.id), String(it.type || 'piece'), Math.round(safeNum(it.qty)), Math.round(safeNum(it.eggs)), safeNum(it.ur), safeNum(it.amt));
  }

  if (fast.stockLogEntry && typeof fast.stockLogEntry === 'object') {
    const l = fast.stockLogEntry;
    const minRow = db.prepare('SELECT COALESCE(MIN(id), 1) AS m FROM stock_log').get();
    const nextMinId = safeNum(minRow && minRow.m) - 1;
    db.prepare(`
      INSERT INTO stock_log (id, ts, iso_date, type, boxes, trays, pieces, note, cloud_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextMinId,
      String(l.ts || ''),
      String(l.isoDate || ''),
      l.type === 'OUT' ? 'OUT' : 'IN',
      Math.round(safeNum(l.boxes)),
      Math.round(safeNum(l.trays)),
      Math.round(safeNum(l.pieces)),
      String(l.note || ''),
      l._cloudId ? String(l._cloudId) : null
    );
  }

  if (fast.udharCustomer && fast.udharCustomer.name) {
    const uc = fast.udharCustomer;
    db.prepare('INSERT OR REPLACE INTO udhar_accounts (customer_name, total) VALUES (?, ?)').run(String(uc.name), safeNum(uc.total));
    if (uc.entry) {
      const e = uc.entry;
      const minU = db.prepare('SELECT COALESCE(MIN(id), 1) AS m FROM udhar_entries').get();
      db.prepare(`
        INSERT INTO udhar_entries (id, customer_name, order_id, party_sale_id, amt, item_desc, boxes, trays, pieces, total_eggs, ts, settled, cloud_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        safeNum(minU && minU.m) - 1,
        String(uc.name),
        e.orderId != null ? safeNum(e.orderId) : null,
        e.partySaleId != null ? safeNum(e.partySaleId) : null,
        safeNum(e.amt),
        String(e.itemDesc || ''),
        Math.round(safeNum(e.boxes)),
        Math.round(safeNum(e.trays)),
        Math.round(safeNum(e.pieces)),
        Math.round(safeNum(e.totalEggs)),
        String(e.ts || ''),
        e.settled ? 1 : 0,
        e._cloudId ? String(e._cloudId) : null
      );
    }
  }
  return true;
}

function saveWorkspaceAtomic(accountsDir, accountKey, payload, opts = {}) {
  const db = getDb(accountsDir, accountKey);
  const tx = db.transaction(() => {
    if (opts.orderFast && !opts.isReset && saveOrderFastTx(db, opts.orderFast)) {
      if (!opts.skipOutbox) {
        db.prepare('INSERT INTO sync_outbox (op_type, entity_type, entity_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(opts.opType || 'create', opts.entityType || 'order', opts.entityId != null ? String(opts.entityId) : null, null, Date.now());
      }
      return;
    }
    if (!opts.isReset && !opts.allowShrink) {
      const existingOrdIds = db.prepare('SELECT id FROM orders').all().map(r => r.id);
      const nextOrdIds = new Set((Array.isArray(payload.orders) ? payload.orders : []).map(o => safeNum(o.id)));
      const missingWithoutTombstone = [];
      const hasTombStmt = db.prepare("SELECT 1 FROM sync_tombstones WHERE entity_type = 'order' AND entity_id = ?");
      for (const id of existingOrdIds) {
        if (!nextOrdIds.has(id) && !hasTombStmt.get(String(id))) {
          missingWithoutTombstone.push(id);
        }
      }
      if (missingWithoutTombstone.length > 0) {
        throw new Error(`Blocked unexpected disappearance of ${missingWithoutTombstone.length} committed order(s) without deletion tombstone`);
      }
    }
    writePayloadToDbTx(db, payload, opts);
    if (opts.isReset) {
      db.exec('DELETE FROM sync_outbox;');
    } else if (!opts.skipOutbox) {
      db.prepare('INSERT INTO sync_outbox (op_type, entity_type, entity_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(opts.opType || 'upsert', opts.entityType || 'workspace', opts.entityId != null ? String(opts.entityId) : null, null, Date.now());
    }
  });
  tx.immediate();
  return { ok: true };
}

function ackOutbox(accountsDir, accountKey) {
  const db = getDb(accountsDir, accountKey);
  const now = Date.now();
  const tx = db.transaction(() => {
    db.prepare('UPDATE sync_outbox SET acked_at = ? WHERE acked_at IS NULL').run(now);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_verified_sync_at', ?)").run(String(now));
  });
  tx.immediate();
  return { ok: true, ackedAt: now };
}

function loadWorkspace(accountsDir, backupDir, accountKey) {
  const mig = migrateFromJsonIfNeeded(accountsDir, backupDir, accountKey);
  const db = getDb(accountsDir, accountKey);
  const hasAny = db.prepare("SELECT 1 FROM meta WHERE key = 'updated_at' OR key = 'migrated_from_json_at'").get();
  if (!hasAny) return { data: null, migration: mig };
  return { data: readPayloadFromDb(db, accountKey), migration: mig };
}

function addTombstone(accountsDir, accountKey, entityType, entityId) {
  const db = getDb(accountsDir, accountKey);
  db.prepare(`
    INSERT INTO sync_tombstones (entity_type, entity_id, deleted_at, synced_at)
    VALUES (?, ?, ?, NULL)
    ON CONFLICT(entity_type, entity_id) DO UPDATE SET deleted_at = excluded.deleted_at, synced_at = NULL
  `).run(String(entityType), String(entityId), Date.now());
}

function hasTombstone(accountsDir, accountKey, entityType, entityId) {
  const db = getDb(accountsDir, accountKey);
  return !!db.prepare('SELECT 1 FROM sync_tombstones WHERE entity_type = ? AND entity_id = ?').get(String(entityType), String(entityId));
}

function markTombstonesSynced(accountsDir, accountKey) {
  const db = getDb(accountsDir, accountKey);
  const now = Date.now();
  db.prepare('UPDATE sync_tombstones SET synced_at = ? WHERE synced_at IS NULL').run(now);
  // Only purge tombstones that HAVE been durably synced AND are older than 30 days.
  // Unsynced tombstones (synced_at IS NULL) NEVER expire regardless of offline duration.
  const cutoff = now - (30 * 24 * 60 * 60 * 1000);
  db.prepare('DELETE FROM sync_tombstones WHERE synced_at IS NOT NULL AND synced_at < ?').run(cutoff);
}

async function backupDatabase(accountsDir, accountKey, destPath) {
  const db = getDb(accountsDir, accountKey);
  await db.backup(destPath);
  return { ok: true, destPath };
}

module.exports = {
  dbPathFor,
  getDb,
  closeDb,
  closeAllDbs,
  loadWorkspace,
  saveWorkspaceAtomic,
  migrateFromJsonIfNeeded,
  readPayloadFromDb,
  addTombstone,
  hasTombstone,
  markTombstonesSynced,
  ackOutbox,
  backupDatabase
};
