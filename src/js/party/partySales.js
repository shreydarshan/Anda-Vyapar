/* ============================================================
   PARTY (BULK / MASS EGG SALES AT CUSTOM RATES)
   Supports named parties, vehicle number, custom rate per egg,
   Cash / Online / Cash+Online / Udhar / Cash+Online+Udhar,
   auto-deducts stock, prints highlighted Party slip with
   auto-close, supports editing & settling Udhar, and feeds
   into Reports.
   ============================================================ */
function formatVehicleNo(raw) {
  const v = (raw || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!v) return '';
  const m = /^([A-Z]{2}\d{2})\s*(\d{4})$/.exec(v);
  return m ? `${m[1]} ${m[2]}` : v;
}

function ensurePartyDateDefault() {
  const el = document.getElementById('ps-date');
  if (el && !el.value) el.value = isoToday();
}

function formatPartySaleTs(isoDateStr) {
  if (!isoDateStr || isoDateStr === isoToday()) return nowStr();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDateStr);
  if (!m) return nowStr();
  const now = new Date();
  const d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), now.getHours(), now.getMinutes(), now.getSeconds());
  return d.toLocaleString('en-IN');
}

function getPartySaleCalcFrom(prefix) {
  const typeEl = document.getElementById(prefix + '-type');
  const qtyEl = document.getElementById(prefix + '-qty');
  const rateEl = document.getElementById(prefix + '-rate');
  const unitEl = document.getElementById(prefix + '-rate-unit');
  const type = typeEl ? typeEl.value : 'box';
  const rateUnit = unitEl ? unitEl.value : 'box';
  const qtyRaw = qtyEl ? qtyEl.value : '';
  const rateRaw = rateEl ? rateEl.value : '';
  const qty = validQtyField(qtyRaw);
  const enteredRate = parseNumField(rateRaw);
  const eggs = (qty && qty > 0) ? eFor(type, qty) : 0;
  const maxRate = rateUnit === 'box' ? MAX_RATE_PER_EGG * BE : MAX_RATE_PER_EGG;
  const rate = Number.isFinite(enteredRate)
    ? (rateUnit === 'box' ? +(enteredRate / BE).toFixed(6) : enteredRate)
    : NaN;
  const total = (eggs > 0 && Number.isFinite(enteredRate) && enteredRate > 0 && enteredRate <= maxRate)
    ? (rateUnit === 'box' ? +((eggs / BE) * enteredRate).toFixed(2) : +(eggs * enteredRate).toFixed(2))
    : 0;
  return { type, rateUnit, qtyRaw, rateRaw, qty, enteredRate, rate, maxRate, eggs, total };
}

function syncPartyPayInputs(source, modeVal, total, cashId, onlineId, statusId) {
  if (modeVal === 'cash_udhar') {
    syncCashUdharInput(total, cashId, statusId);
    return;
  }
  if (modeVal === 'split') {
    syncSplitPayInputs(source, total, cashId, onlineId, statusId);
    return;
  }
  if (modeVal !== 'udhar_split') return;
  const cashEl = document.getElementById(cashId);
  const onlineEl = document.getElementById(onlineId);
  const statusEl = document.getElementById(statusId);
  if (!cashEl || !onlineEl || !statusEl) return;
  const tot = +(Number(total) || 0).toFixed(2);
  if (!(tot > 0)) {
    statusEl.style.color = 'var(--t2)';
    statusEl.textContent = lang === 'hi' ? 'मात्रा और दर डालें' : 'Enter qty and rate';
    return;
  }
  const c = cashEl.value === '' ? 0 : parseNumField(cashEl.value);
  const o = onlineEl.value === '' ? 0 : parseNumField(onlineEl.value);
  if (!Number.isFinite(c) || !Number.isFinite(o) || c < 0 || o < 0) {
    statusEl.style.color = 'var(--red)';
    statusEl.textContent = lang === 'hi' ? 'सही राशि डालें' : 'Enter valid amounts';
    return;
  }
  const paid = +(c + o).toFixed(2);
  const udharRem = +(tot - paid).toFixed(2);
  if (udharRem < -0.01) {
    statusEl.style.color = 'var(--red)';
    statusEl.textContent = (lang === 'hi'
      ? `नकद + ऑनलाइन (${formatIndianCurrency(paid)}) कुल (${formatIndianCurrency(tot)}) से ज्यादा है`
      : `Cash + Online (${formatIndianCurrency(paid)}) exceeds total (${formatIndianCurrency(tot)})`);
  } else if (Math.abs(udharRem) <= 0.01) {
    statusEl.style.color = 'var(--grn)';
    statusEl.textContent = lang === 'hi' ? '✓ पूरा भुगतान (उधार: ₹0)' : '✓ Full paid (Udhar: ₹0)';
  } else {
    statusEl.style.color = 'var(--pur)';
    statusEl.textContent = (lang === 'hi' ? 'बाकी उधार: ' : 'Udhar (Pending): ') + formatIndianCurrency(udharRem);
  }
}

function resolvePartyPayment(modeVal, totalAmt, cashId, onlineId) {
  if (modeVal === 'yes') {
    return { ok: true, paymentMode: 'udhar', cashAmt: 0, onlineAmt: 0, udharAmt: totalAmt };
  }
  if (modeVal === 'cash_udhar') {
    const res = resolveOrderPayment('cash_udhar', totalAmt, cashId, onlineId);
    if (!res.ok) return res;
    return { ok: true, paymentMode: res.paymentMode, cashAmt: res.cashAmt, onlineAmt: 0, udharAmt: res.udharAmt != null ? res.udharAmt : 0 };
  }
  if (modeVal === 'udhar_split') {
    const cashEl = document.getElementById(cashId);
    const onlineEl = document.getElementById(onlineId);
    const c = (cashEl && cashEl.value !== '') ? parseNumField(cashEl.value) : 0;
    const o = (onlineEl && onlineEl.value !== '') ? parseNumField(onlineEl.value) : 0;
    if (!Number.isFinite(c) || !Number.isFinite(o) || c < 0 || o < 0) {
      return { ok: false, error: lang === 'hi' ? 'सही नकद / ऑनलाइन राशि डालें' : 'Enter valid Cash / Online amounts' };
    }
    const cashAmt = +c.toFixed(2);
    const onlineAmt = +o.toFixed(2);
    const paid = +(cashAmt + onlineAmt).toFixed(2);
    if (paid > totalAmt + 0.01) {
      return {
        ok: false,
        error: lang === 'hi'
          ? `नकद + ऑनलाइन (${formatIndianCurrency(paid)}) कुल (${formatIndianCurrency(totalAmt)}) से ज्यादा नहीं हो सकता`
          : `Cash + Online (${formatIndianCurrency(paid)}) cannot exceed total (${formatIndianCurrency(totalAmt)})`
      };
    }
    const udharAmt = Math.max(0, +(totalAmt - paid).toFixed(2));
    if (udharAmt <= 0.01) {
      const m = cashAmt > 0 && onlineAmt > 0 ? 'split' : onlineAmt > 0 ? 'online' : 'cash';
      return { ok: true, paymentMode: m, cashAmt, onlineAmt, udharAmt: 0 };
    }
    if (paid <= 0) {
      return { ok: true, paymentMode: 'udhar', cashAmt: 0, onlineAmt: 0, udharAmt: totalAmt };
    }
    return { ok: true, paymentMode: 'udhar_split', cashAmt, onlineAmt, udharAmt };
  }
  const res = resolveOrderPayment(modeVal, totalAmt, cashId, onlineId);
  if (!res.ok) return res;
  return { ok: true, paymentMode: res.paymentMode, cashAmt: res.cashAmt, onlineAmt: res.onlineAmt, udharAmt: 0 };
}

function calcPartySaleAmt() {
  const c = getPartySaleCalcFrom('ps');
  const el = document.getElementById('ps-preview');
  const det = document.getElementById('ps-preview-detail');
  const warn = document.getElementById('ps-warn');

  if (c.rateRaw && (!Number.isFinite(c.enteredRate) || c.enteredRate <= 0 || c.enteredRate > c.maxRate)) {
    if (el) el.textContent = '₹ —';
    if (det) det.textContent = '';
    if (warn) {
      warn.style.display = 'block';
      warn.textContent = lang === 'hi'
        ? `दर ₹0.01 और ₹${formatIndianNumber(c.maxRate)} के बीच होनी चाहिए`
        : `Rate must be between ₹0.01 and ₹${formatIndianNumber(c.maxRate)}`;
    }
    return;
  }
  if (c.qtyRaw && c.qty === null) {
    if (el) el.textContent = '₹ —';
    if (det) det.textContent = '';
    if (warn) {
      warn.style.display = 'block';
      warn.textContent = lang === 'hi'
        ? `मात्रा 1 और ${formatIndianNumber(MAX_QTY_PER_FIELD)} के बीच होनी चाहिए`
        : `Quantity must be between 1 and ${formatIndianNumber(MAX_QTY_PER_FIELD)}`;
    }
    return;
  }
  if (warn) warn.style.display = 'none';

  if (!c.total) {
    if (el) el.textContent = '₹ —';
    if (det) det.textContent = '';
  } else {
    if (el) el.innerHTML = formatExpandableCurrency(c.total);
    if (det) {
      const unitLbl = c.rateUnit === 'box' ? (lang === 'hi' ? 'बॉक्स' : 'box') : (lang === 'hi' ? 'अंडा' : 'egg');
      det.textContent = formatIndianNumber(c.qty) + ' ' + tName(c.type) + ' @ ₹' + trimTrailingZeros(formatIndianNumber(c.enteredRate, 2)) + '/' + unitLbl + ' = ' + formatIndianCurrency(c.total);
    }
  }

  const modeVal = (document.getElementById('ps-pay-mode') || {}).value || 'no';
  syncPartyPayInputs(null, modeVal, c.total, 'ps-pay-cash', 'ps-pay-online', 'ps-split-status');
}

function onPartyPayModeChange() {
  const mode = (document.getElementById('ps-pay-mode') || {}).value || 'no';
  const row = document.getElementById('ps-split-row');
  const onlineWrap = document.getElementById('ps-pay-online-wrap');
  const showSplit = (mode === 'split' || mode === 'udhar_split' || mode === 'cash_udhar');
  if (row) row.style.display = showSplit ? 'block' : 'none';
  if (onlineWrap) onlineWrap.style.display = (mode === 'split' || mode === 'udhar_split') ? '' : 'none';
  if (showSplit) {
    const c = getPartySaleCalcFrom('ps');
    syncPartyPayInputs(null, mode, c.total, 'ps-pay-cash', 'ps-pay-online', 'ps-split-status');
    const pc = document.getElementById('ps-pay-cash');
    if (pc) pc.focus();
  }
}

function onPartySplitInput(source) {
  const mode = (document.getElementById('ps-pay-mode') || {}).value || 'no';
  const c = getPartySaleCalcFrom('ps');
  syncPartyPayInputs(source, mode, c.total, 'ps-pay-cash', 'ps-pay-online', 'ps-split-status');
}

function refreshPartyDatalist() {
  const dl = document.getElementById('ps-datalist');
  if (!dl) return;
  const names = [...new Set(partySales.map(s => s.partyName).filter(Boolean))];
  dl.innerHTML = names.map(n => `<option value="${n}">`).join('');
}

function removePartyUdharEntry(partySaleId, partyNameHint) {
  const names = partyNameHint && udhar[partyNameHint] ? [partyNameHint] : Object.keys(udhar);
  names.forEach(name => {
    const u = udhar[name];
    if (!u || !Array.isArray(u.entries)) return;
    const idx = u.entries.findIndex(e => e.partySaleId === partySaleId);
    if (idx === -1) return;
    const e = u.entries[idx];
    if (!e.settled) u.total = Math.max(0, +(safeNum(u.total) - safeNum(e.amt)).toFixed(2));
    u.entries.splice(idx, 1);
    if (!u.entries.length && !(u.settlements || []).length) delete udhar[name];
  });
}

function upsertPartyUdharEntry(sale, oldPartyName, opts) {
  removePartyUdharEntry(sale.id, oldPartyName);
  const silent = !!(opts && opts.silent);
  if (!(safeNum(sale.udharAmt) > 0)) {
    if (!silent) {
      if (typeof updUdharCount === 'function') updUdharCount();
      if (typeof refreshUdharDatalist === 'function') refreshUdharDatalist();
      if (typeof renderUdhar === 'function') renderUdhar();
    }
    return;
  }
  if (!udhar[sale.partyName]) udhar[sale.partyName] = { entries: [], total: 0, settlements: [] };
  udhar[sale.partyName].entries.unshift({
    orderId: null,
    partySaleId: sale.id,
    amt: +safeNum(sale.udharAmt).toFixed(2),
    itemDesc: (lang === 'hi' ? 'पार्टी: ' : 'Party: ') + formatIndianNumber(sale.qty) + ' ' + tName(sale.type) + (sale.vehicleNo ? ' [' + sale.vehicleNo + ']' : ''),
    boxes: sale.boxes,
    trays: sale.trays,
    pieces: sale.pieces,
    totalEggs: sale.eggs,
    ts: sale.ts,
    settled: false
  });
  udhar[sale.partyName].total = +(safeNum(udhar[sale.partyName].total) + safeNum(sale.udharAmt)).toFixed(2);
  if (!silent) {
    if (typeof updUdharCount === 'function') updUdharCount();
    if (typeof refreshUdharDatalist === 'function') refreshUdharDatalist();
    if (typeof renderUdhar === 'function') renderUdhar();
  }
}

function reconcilePartyUdharEntries(opts) {
  if (!Array.isArray(partySales)) return;
  partySales.forEach(s => {
    if (!(safeNum(s.udharAmt) > 0)) return;
    const u = udhar[s.partyName];
    if (u && Array.isArray(u.entries)) {
      const byId = u.entries.some(e => e.partySaleId === s.id);
      if (byId) return;
      // If pulled from cloud without partySaleId metadata, link existing
      // matching Party udhar entry instead of inserting a duplicate.
      const pulledMatch = u.entries.find(e =>
        !e.orderId && !e.partySaleId &&
        Math.abs(safeNum(e.amt) - safeNum(s.udharAmt)) <= 0.01 &&
        (/^(Party:|पार्टी:)/.test(String(e.itemDesc || '')))
      );
      if (pulledMatch) {
        pulledMatch.partySaleId = s.id;
        return;
      }
    }
    upsertPartyUdharEntry(s, undefined, opts);
  });
}

let _addingPartySale = false;

async function addPartySale() {
  if (_addingPartySale) return;
  const nameEl = document.getElementById('ps-name');
  const phoneEl = document.getElementById('ps-phone');
  const vehEl = document.getElementById('ps-vehicle');
  const warnEl = document.getElementById('ps-warn');
  const partyName = nameEl ? nameEl.value.trim() : '';
  const phone = phoneEl ? phoneEl.value.trim() : '';
  const vehicleNo = formatVehicleNo(vehEl ? vehEl.value : '');
  const c = getPartySaleCalcFrom('ps');

  if (!partyName) {
    warnEl.textContent = lang === 'hi' ? 'पार्टी का नाम डालें' : 'Enter a party name';
    warnEl.style.display = 'block';
    if (nameEl) nameEl.focus();
    return;
  }
  if (!c.qty || c.qty <= 0) {
    warnEl.textContent = lang === 'hi'
      ? `मात्रा 1 और ${formatIndianNumber(MAX_QTY_PER_FIELD)} के बीच होनी चाहिए`
      : `Quantity must be between 1 and ${formatIndianNumber(MAX_QTY_PER_FIELD)}`;
    warnEl.style.display = 'block';
    return;
  }
  if (!Number.isFinite(c.enteredRate) || c.enteredRate <= 0 || c.enteredRate > c.maxRate) {
    warnEl.textContent = lang === 'hi'
      ? `दर ₹0.01 और ₹${formatIndianNumber(c.maxRate)} के बीच होनी चाहिए`
      : `Rate must be between ₹0.01 and ₹${formatIndianNumber(c.maxRate)}`;
    warnEl.style.display = 'block';
    return;
  }
  if (c.eggs > stock.eggs) {
    warnEl.textContent = '⚠️ ' + (lang === 'hi'
      ? `स्टॉक में सिर्फ ${bdStr(stock.eggs)} बचा है, ${bdStr(c.eggs)} चाहिए।`
      : `Insufficient stock: only ${bdStr(stock.eggs)} available, but ${bdStr(c.eggs)} requested.`);
    warnEl.style.display = 'block';
    return;
  }

  const modeVal = (document.getElementById('ps-pay-mode') || {}).value || 'no';
  const payInfo = resolvePartyPayment(modeVal, c.total, 'ps-pay-cash', 'ps-pay-online');
  if (!payInfo.ok) {
    warnEl.textContent = payInfo.error;
    warnEl.style.display = 'block';
    toast(payInfo.error, 'te');
    return;
  }

  const dateEl = document.getElementById('ps-date');
  const rawDate = dateEl ? dateEl.value : '';
  if (rawDate && !isValidCalendarDate(rawDate)) {
    warnEl.textContent = invalidDateMessage(rawDate);
    warnEl.style.display = 'block';
    return;
  }

  warnEl.style.display = 'none';
  _addingPartySale = true;
  try {
    const bd = eggBD(c.eggs);
    const isoDate = (rawDate && isValidCalendarDate(rawDate)) ? rawDate : isoToday();
    const ts = formatPartySaleTs(isoDate);
    const sale = {
      id: Date.now() + Math.floor(Math.random() * 1000),
      partyName,
      phone,
      vehicleNo,
      type: c.type,
      qty: c.qty,
      ratePerEgg: c.rate,
      rateUnit: c.rateUnit,
      enteredRate: c.enteredRate,
      eggs: c.eggs,
      boxes: bd.boxes,
      trays: bd.trays,
      pieces: bd.pieces,
      totalAmt: c.total,
      paymentMode: payInfo.paymentMode,
      cashAmt: payInfo.cashAmt,
      onlineAmt: payInfo.onlineAmt,
      udharAmt: payInfo.udharAmt,
      ts,
      isoDate
    };

    stock.eggs = Math.max(0, stock.eggs - c.eggs);
    stockLog.unshift({
      ts,
      isoDate,
      type: 'OUT',
      boxes: bd.boxes,
      trays: bd.trays,
      pieces: bd.pieces,
      note: (lang === 'hi' ? 'पार्टी बिक्री — ' : 'Party Sale — ') + partyName + (vehicleNo ? ' [' + vehicleNo + ']' : '') + ' (' + c.qty + ' ' + tName(c.type) + ' @ ₹' + trimTrailingZeros(formatIndianNumber(c.rate, 2)) + ')'
    });
    partySales.unshift(sale);
    upsertPartyUdharEntry(sale);

    ['ps-name', 'ps-phone', 'ps-vehicle', 'ps-qty', 'ps-rate', 'ps-pay-cash', 'ps-pay-online'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    if (dateEl) dateEl.value = isoToday();
    const unitEl = document.getElementById('ps-rate-unit');
    if (unitEl) unitEl.value = 'box';
    const modeEl = document.getElementById('ps-pay-mode');
    if (modeEl) modeEl.value = 'no';
    onPartyPayModeChange();
    const stEl = document.getElementById('ps-split-status'); if (stEl) stEl.textContent = '';
    const pvEl = document.getElementById('ps-preview'); if (pvEl) pvEl.textContent = '₹ —';
    const detEl = document.getElementById('ps-preview-detail'); if (detEl) detEl.textContent = '';

    if (typeof svNow === 'function') {
      const saveRes = await svNow({ opType: 'create', entityType: 'party_sale', entityId: sale.id });
      if (saveRes && saveRes.ok === false) {
        toast((lang === 'hi' ? 'लोकल सेव विफल: ' : 'Local save failed: ') + (saveRes.error || ''), 'te');
        return;
      }
    } else {
      sv();
    }
    refreshPartyDatalist();
    renderPartySales();
    renderStock();
    renderStockLog();
    renderReport();
    if (typeof SyncService !== 'undefined') SyncService.syncInBackground();
    toast((lang === 'hi' ? 'पार्टी बिक्री दर्ज, स्टॉक घटा — ' : 'Party sale recorded, stock updated — ') + bdStr(c.eggs), 'ts');

    if (typeof handlePartySalePrinting === 'function') {
      await handlePartySalePrinting(sale);
    }
  } finally {
    _addingPartySale = false;
  }
}

function viewPartySlip(id) {
  const s = partySales.find(x => x.id === id);
  if (!s) return;
  if (typeof openPartySlipModal === 'function') openPartySlipModal(s);
}

// ── EDIT PARTY SALE ─────────────────────────────────────────
let _edpsId = null;

function openEditPartySale(id) {
  const s = partySales.find(x => x.id === id);
  if (!s) return;
  _edpsId = id;
  document.getElementById('edps-name').value = s.partyName || '';
  document.getElementById('edps-phone').value = s.phone || '';
  document.getElementById('edps-vehicle').value = s.vehicleNo || '';
  const edDateEl = document.getElementById('edps-date');
  if (edDateEl) edDateEl.value = s.isoDate || isoToday();
  document.getElementById('edps-type').value = s.type || 'box';
  const edUnitEl = document.getElementById('edps-rate-unit');
  if (edUnitEl) edUnitEl.value = s.rateUnit || 'egg';
  document.getElementById('edps-qty').value = ''; setCommaInputVal('edps-qty', s.qty || '');
  setCommaInputVal('edps-rate', s.enteredRate != null ? s.enteredRate : (s.ratePerEgg || ''));

  const modeSelect = s.paymentMode === 'udhar' ? 'yes'
    : (s.paymentMode === 'cash_udhar' || s.paymentMode === 'udhar_split' || s.paymentMode === 'split' || s.paymentMode === 'online') ? s.paymentMode
    : 'no';
  document.getElementById('edps-pay-mode').value = modeSelect;
  setCommaInputVal('edps-pay-cash', s.cashAmt > 0 ? s.cashAmt : '');
  setCommaInputVal('edps-pay-online', s.onlineAmt > 0 ? s.onlineAmt : '');
  document.getElementById('edps-warn').style.display = 'none';
  onEditPartyPayModeChange();
  calcEditPartySaleAmt();
  document.getElementById('edps-modal').style.display = 'flex';
}

function closeEditPartySale() {
  document.getElementById('edps-modal').style.display = 'none';
  _edpsId = null;
}

function calcEditPartySaleAmt() {
  const c = getPartySaleCalcFrom('edps');
  const pv = document.getElementById('edps-preview');
  if (pv) pv.textContent = c.total ? formatIndianCurrency(c.total) : '₹0.00';
  const modeVal = (document.getElementById('edps-pay-mode') || {}).value || 'no';
  syncPartyPayInputs(null, modeVal, c.total, 'edps-pay-cash', 'edps-pay-online', 'edps-split-status');
}

function onEditPartyPayModeChange() {
  const mode = (document.getElementById('edps-pay-mode') || {}).value || 'no';
  const row = document.getElementById('edps-split-row');
  const onlineWrap = document.getElementById('edps-pay-online-wrap');
  const showSplit = (mode === 'split' || mode === 'udhar_split' || mode === 'cash_udhar');
  if (row) row.style.display = showSplit ? 'block' : 'none';
  if (onlineWrap) onlineWrap.style.display = (mode === 'split' || mode === 'udhar_split') ? '' : 'none';
  if (showSplit) {
    const c = getPartySaleCalcFrom('edps');
    syncPartyPayInputs(null, mode, c.total, 'edps-pay-cash', 'edps-pay-online', 'edps-split-status');
  }
}

function onEditPartySplitInput(source) {
  const mode = (document.getElementById('edps-pay-mode') || {}).value || 'no';
  const c = getPartySaleCalcFrom('edps');
  syncPartyPayInputs(source, mode, c.total, 'edps-pay-cash', 'edps-pay-online', 'edps-split-status');
}

function saveEditPartySale() {
  if (_edpsId === null) return;
  const s = partySales.find(x => x.id === _edpsId);
  if (!s) { closeEditPartySale(); return; }

  const warnEl = document.getElementById('edps-warn');
  const partyName = document.getElementById('edps-name').value.trim();
  const phone = document.getElementById('edps-phone').value.trim();
  const vehicleNo = formatVehicleNo(document.getElementById('edps-vehicle').value);
  const c = getPartySaleCalcFrom('edps');

  const edDateEl = document.getElementById('edps-date');
  const rawDate = edDateEl ? edDateEl.value : '';
  if (rawDate && !isValidCalendarDate(rawDate)) {
    warnEl.textContent = invalidDateMessage(rawDate);
    warnEl.style.display = 'block';
    return;
  }

  if (!partyName) { warnEl.textContent = lang === 'hi' ? 'पार्टी का नाम डालें' : 'Enter a party name'; warnEl.style.display = 'block'; return; }
  if (!c.qty || c.qty <= 0) { warnEl.textContent = lang === 'hi' ? 'सही मात्रा डालें' : 'Enter valid quantity'; warnEl.style.display = 'block'; return; }
  if (!Number.isFinite(c.enteredRate) || c.enteredRate <= 0 || c.enteredRate > c.maxRate) { warnEl.textContent = lang === 'hi' ? 'सही दर डालें' : 'Enter valid rate'; warnEl.style.display = 'block'; return; }

  const available = stock.eggs + safeNum(s.eggs);
  if (c.eggs > available) {
    warnEl.textContent = '⚠️ ' + (lang === 'hi'
      ? `स्टॉक कम है — अधिकतम ${bdStr(available)} उपलब्ध`
      : `Insufficient stock — max ${bdStr(available)} available`);
    warnEl.style.display = 'block';
    return;
  }

  const modeVal = document.getElementById('edps-pay-mode').value;
  const payInfo = resolvePartyPayment(modeVal, c.total, 'edps-pay-cash', 'edps-pay-online');
  if (!payInfo.ok) { warnEl.textContent = payInfo.error; warnEl.style.display = 'block'; return; }

  const oldEggs = safeNum(s.eggs);
  const oldPartyName = s.partyName;
  stock.eggs = Math.min(MAX_STOCK_EGGS, available - c.eggs);
  if (c.eggs !== oldEggs) {
    const diff = Math.abs(c.eggs - oldEggs);
    const diffBd = eggBD(diff);
    stockLog.unshift({
      ts: nowStr(),
      isoDate: isoToday(),
      type: c.eggs > oldEggs ? 'OUT' : 'IN',
      boxes: diffBd.boxes, trays: diffBd.trays, pieces: diffBd.pieces,
      note: (lang === 'hi' ? 'पार्टी बिक्री संपादित — ' : 'Party sale edited — ') + partyName
    });
  }

  const bd = eggBD(c.eggs);
  if (rawDate && isValidCalendarDate(rawDate) && rawDate !== s.isoDate) {
    s.isoDate = rawDate;
    s.ts = formatPartySaleTs(rawDate);
  }
  s.partyName = partyName;
  s.phone = phone;
  s.vehicleNo = vehicleNo;
  s.type = c.type;
  s.qty = c.qty;
  s.ratePerEgg = c.rate;
  s.rateUnit = c.rateUnit;
  s.enteredRate = c.enteredRate;
  s.eggs = c.eggs;
  s.boxes = bd.boxes; s.trays = bd.trays; s.pieces = bd.pieces;
  s.totalAmt = c.total;
  s.paymentMode = payInfo.paymentMode;
  s.cashAmt = payInfo.cashAmt;
  s.onlineAmt = payInfo.onlineAmt;
  s.udharAmt = payInfo.udharAmt;
  upsertPartyUdharEntry(s, oldPartyName);

  closeEditPartySale();
  refreshPartyDatalist();
  renderPartySales();
  renderStock();
  renderStockLog();
  renderReport();
  svSync();
  toast(lang === 'hi' ? 'पार्टी बिक्री अपडेट की गई' : 'Party sale updated', 'ts');
}

// ── PARTY UDHAR SETTLEMENT ──────────────────────────────────
let _psSettleParty = '';

function openPartySettleModal(partyName) {
  const pend = partySales.filter(s => s.partyName === partyName && safeNum(s.udharAmt) > 0)
    .reduce((sum, s) => sum + safeNum(s.udharAmt), 0);
  if (pend <= 0) { toast(lang === 'hi' ? 'कोई बकाया नहीं' : 'No pending udhar', 'ti'); return; }
  _psSettleParty = partyName;
  document.getElementById('ps-settle-body').innerHTML = `
    <div style="background:var(--pbg);border:1px solid var(--pb);border-radius:var(--rs);padding:.9rem;margin-bottom:.85rem">
      <div style="font-family:'Baloo 2',cursive;font-size:15px;font-weight:700;color:var(--pur)">${partyName}</div>
      <div style="font-size:13px;margin-top:4px;color:var(--t2)">${lang === 'hi' ? 'कुल बकाया:' : 'Total pending:'} <strong style="color:var(--red);font-size:16px">${formatExpandableCurrency(pend)}</strong></div>
    </div>
  `;
  document.getElementById('ps-settle-mode').value = 'cash';
  document.getElementById('ps-settle-amt').value = '';
  document.getElementById('ps-settle-cash').value = '';
  document.getElementById('ps-settle-online').value = '';
  document.getElementById('ps-settle-split-total').textContent = '';
  document.getElementById('ps-settle-rem').textContent = '';
  onPartySettleModeChange();
  document.getElementById('ps-settle-modal').style.display = 'flex';
  const inp = document.getElementById('ps-settle-amt');
  if (inp) inp.focus();
}

function closePartySettleModal() {
  document.getElementById('ps-settle-modal').style.display = 'none';
  _psSettleParty = '';
}

function onPartySettleModeChange() {
  const mode = document.getElementById('ps-settle-mode').value;
  document.getElementById('ps-settle-single').style.display = mode === 'split' ? 'none' : 'block';
  document.getElementById('ps-settle-split').style.display = mode === 'split' ? 'block' : 'none';
  if (mode === 'split') document.getElementById('ps-settle-cash').focus();
  else document.getElementById('ps-settle-amt').focus();
  onPartySettleInput();
}

function getPartySettleBreakdown() {
  const mode = document.getElementById('ps-settle-mode').value;
  if (mode === 'split') {
    const c = document.getElementById('ps-settle-cash').value === '' ? 0 : parseNumField(document.getElementById('ps-settle-cash').value);
    const o = document.getElementById('ps-settle-online').value === '' ? 0 : parseNumField(document.getElementById('ps-settle-online').value);
    if (!Number.isFinite(c) || !Number.isFinite(o) || c < 0 || o < 0) return { valid: false, amt: 0, cashAmt: 0, onlineAmt: 0 };
    const amt = +(c + o).toFixed(2);
    return { valid: amt > 0, amt, cashAmt: +c.toFixed(2), onlineAmt: +o.toFixed(2) };
  }
  const amt = parseNumField(document.getElementById('ps-settle-amt').value) || 0;
  return {
    valid: amt > 0,
    amt: +amt.toFixed(2),
    cashAmt: mode === 'online' ? 0 : +amt.toFixed(2),
    onlineAmt: mode === 'online' ? +amt.toFixed(2) : 0
  };
}

function onPartySettleInput() {
  if (!_psSettleParty) return;
  const mode = document.getElementById('ps-settle-mode').value;
  const bp = getPartySettleBreakdown();
  const stEl = document.getElementById('ps-settle-split-total');
  if (stEl) {
    stEl.textContent = (mode === 'split' && bp.valid && bp.amt > 0)
      ? (lang === 'hi' ? 'कुल प्राप्त: ' : 'Total received: ') + formatIndianCurrency(bp.amt)
      : '';
  }
  const pend = partySales.filter(s => s.partyName === _psSettleParty && safeNum(s.udharAmt) > 0)
    .reduce((sum, s) => sum + safeNum(s.udharAmt), 0);
  const el = document.getElementById('ps-settle-rem');
  if (!bp.valid || bp.amt <= 0) { el.textContent = ''; return; }
  if (bp.amt > pend + 0.001) {
    el.style.color = 'var(--red)';
    el.textContent = (lang === 'hi' ? '⚠️ राशि बकाया से ज्यादा है! बकाया: ' : '⚠️ Amount exceeds pending! Pending: ') + formatIndianCurrency(pend);
  } else if (Math.abs(bp.amt - pend) <= 0.001) {
    el.style.color = 'var(--grn)';
    el.textContent = lang === 'hi' ? '✓ पूरा बकाया चुकता हो जाएगा' : '✓ Full amount — udhar cleared!';
  } else {
    el.style.color = 'var(--t2)';
    el.textContent = (lang === 'hi' ? 'भुगतान के बाद बकाया: ' : 'Remaining after payment: ') + formatIndianCurrency(Math.max(0, pend - bp.amt));
  }
}

function confirmPartySettle() {
  if (!_psSettleParty) return;
  const bp = getPartySettleBreakdown();
  if (!bp.valid || bp.amt <= 0) { toast(lang === 'hi' ? 'सही राशि डालें' : 'Enter valid amount', 'te'); return; }
  const pend = partySales.filter(s => s.partyName === _psSettleParty && safeNum(s.udharAmt) > 0)
    .reduce((sum, s) => sum + safeNum(s.udharAmt), 0);
  if (bp.amt > pend + 0.001) { toast(lang === 'hi' ? 'राशि बकाया से ज्यादा नहीं हो सकती' : 'Amount cannot exceed pending', 'te'); return; }

  let remCash = bp.cashAmt;
  let remOnline = bp.onlineAmt;
  const oldestFirst = [...partySales].reverse().filter(s => s.partyName === _psSettleParty && safeNum(s.udharAmt) > 0);
  const u = udhar[_psSettleParty];
  if (u) {
    if (!u.settlements) u.settlements = [];
    u.settlements.unshift({
      amt: +bp.amt.toFixed(2),
      paymentMode: bp.cashAmt > 0 && bp.onlineAmt > 0 ? 'split' : bp.onlineAmt > 0 ? 'online' : 'cash',
      cashAmt: bp.cashAmt,
      onlineAmt: bp.onlineAmt,
      ts: nowStr(),
      isoDate: isoToday()
    });
  }
  for (const s of oldestFirst) {
    let remNeed = safeNum(s.udharAmt);
    if (remNeed <= 0 || (remCash <= 0 && remOnline <= 0)) break;
    const takeCash = Math.min(remNeed, remCash);
    remCash = +(remCash - takeCash).toFixed(2);
    remNeed = +(remNeed - takeCash).toFixed(2);
    const takeOnline = Math.min(remNeed, remOnline);
    remOnline = +(remOnline - takeOnline).toFixed(2);
    remNeed = +(remNeed - takeOnline).toFixed(2);
    const applied = +(takeCash + takeOnline).toFixed(2);

    s.cashAmt = +(safeNum(s.cashAmt) + takeCash).toFixed(2);
    s.onlineAmt = +(safeNum(s.onlineAmt) + takeOnline).toFixed(2);
    s.udharAmt = Math.max(0, remNeed);
    if (s.udharAmt <= 0.001) {
      s.udharAmt = 0;
      s.paymentMode = (s.cashAmt > 0 && s.onlineAmt > 0) ? 'split' : s.onlineAmt > 0 ? 'online' : 'cash';
    } else {
      s.paymentMode = (s.cashAmt > 0 || s.onlineAmt > 0) ? 'udhar_split' : 'udhar';
    }
    if (u && Array.isArray(u.entries) && applied > 0) {
      const ue = u.entries.find(e => e.partySaleId === s.id);
      if (ue && !ue.settled) {
        const nextAmt = +(safeNum(ue.amt) - applied).toFixed(2);
        if (nextAmt <= 0.001) { ue.amt = 0; ue.settled = true; }
        else ue.amt = nextAmt;
      }
    }
  }
  if (u) {
    u.total = Math.max(0, +(safeNum(u.total) - bp.amt).toFixed(2));
    if (typeof updUdharCount === 'function') updUdharCount();
    if (typeof renderUdhar === 'function') renderUdhar();
  }

  closePartySettleModal();
  renderPartySales();
  renderReport();
  svSync();
  toast(formatIndianCurrency(bp.amt) + (lang === 'hi' ? ' प्राप्त हुआ — पार्टी उधार अपडेट' : ' received — party udhar updated'), 'ts');
}

async function delPartySale(id) {
  const idx = partySales.findIndex(s => s.id === id);
  if (idx === -1) return;
  const s = partySales[idx];
  const msg = lang === 'hi'
    ? `${s.partyName} की बिक्री (${formatIndianCurrency(s.totalAmt)}) हटाएं? स्टॉक वापस जुड़ जाएगा।`
    : `Delete party sale for ${s.partyName} (${formatIndianCurrency(s.totalAmt)})? Stock will be restored.`;
  if (!(await showConfirm(msg))) return;

  partySales.splice(idx, 1);
  if (typeof SyncQueue !== 'undefined' && typeof SyncQueue.addTombstone === 'function') SyncQueue.addTombstone('partySale', s.id);
  removePartyUdharEntry(s.id, s.partyName);
  if (typeof updUdharCount === 'function') updUdharCount();
  if (typeof refreshUdharDatalist === 'function') refreshUdharDatalist();
  if (typeof renderUdhar === 'function') renderUdhar();
  if (s.eggs > 0) {
    stock.eggs = Math.min(MAX_STOCK_EGGS, stock.eggs + s.eggs);
    const bd = eggBD(s.eggs);
    stockLog.unshift({
      ts: nowStr(),
      isoDate: isoToday(),
      type: 'IN',
      boxes: bd.boxes,
      trays: bd.trays,
      pieces: bd.pieces,
      note: (lang === 'hi' ? 'पार्टी बिक्री हटाई, स्टॉक वापस — ' : 'Party sale deleted, stock restored — ') + s.partyName
    });
  }
  refreshPartyDatalist();
  renderPartySales();
  renderStock();
  renderStockLog();
  renderReport();
  svSync();
  toast(lang === 'hi' ? 'पार्टी बिक्री हटाई गई' : 'Party sale deleted', 'ti');
}

const onPartySearchInput = debounce(() => renderPartySales(), 200);
const _partyShownCount = {};
function showMorePartyEntries(name) {
  _partyShownCount[name] = (_partyShownCount[name] || 5) + 5;
  renderPartySales();
}
function showLessPartyEntries(name) {
  delete _partyShownCount[name];
  renderPartySales();
}

function renderPartySales() {
  ensurePartyDateDefault();
  const listEl = document.getElementById('ps-list');
  const emEl = document.getElementById('ps-empty');
  if (!listEl || !emEl) return;

  const q = ((document.getElementById('ps-search') || {}).value || '').trim().toLowerCase();
  const grouped = {};
  partySales.forEach(s => {
    const key = s.partyName || 'Party';
    if (!grouped[key]) grouped[key] = { name: key, phone: '', sales: [], eggs: 0, total: 0, cash: 0, online: 0, udhar: 0 };
    if (s.phone && !grouped[key].phone) grouped[key].phone = s.phone;
    grouped[key].sales.push(s);
    grouped[key].eggs += safeNum(s.eggs);
    grouped[key].total += safeNum(s.totalAmt);
    grouped[key].cash += safeNum(s.cashAmt);
    grouped[key].online += safeNum(s.onlineAmt);
    grouped[key].udhar += safeNum(s.udharAmt);
  });

  const allParties = Object.values(grouped);
  const totEggs = partySales.reduce((s, x) => s + safeNum(x.eggs), 0);
  const totRev = partySales.reduce((s, x) => s + safeNum(x.totalAmt), 0);
  const totCash = partySales.reduce((s, x) => s + safeNum(x.cashAmt), 0);
  const totOnline = partySales.reduce((s, x) => s + safeNum(x.onlineAmt), 0);
  const totUdhar = partySales.reduce((s, x) => s + safeNum(x.udharAmt), 0);
  const totBD = eggBD(totEggs);

  const pCntEl = document.getElementById('ps-parties'); if (pCntEl) pCntEl.textContent = allParties.length;
  const bCntEl = document.getElementById('ps-boxes'); if (bCntEl) bCntEl.innerHTML = formatExpandableNumber(totBD.boxes);
  const rEl = document.getElementById('ps-rev'); if (rEl) rEl.innerHTML = formatExpandableCurrency(totRev);
  const cEl = document.getElementById('ps-cash'); if (cEl) cEl.innerHTML = formatExpandableCurrency(totCash);
  const oEl = document.getElementById('ps-online'); if (oEl) oEl.innerHTML = formatExpandableCurrency(totOnline);
  const uEl = document.getElementById('ps-udhar'); if (uEl) uEl.innerHTML = formatExpandableCurrency(totUdhar);

  const visible = allParties.filter(p => !q || p.name.toLowerCase().includes(q));
  if (!visible.length) {
    emEl.style.display = 'block';
    listEl.innerHTML = '';
    return;
  }
  emEl.style.display = 'none';

  listEl.innerHTML = visible.map(p => {
    const pBD = eggBD(p.eggs);
    const bdParts = [];
    if (pBD.boxes) bdParts.push(formatIndianNumber(pBD.boxes) + ' box');
    if (pBD.trays) bdParts.push(formatIndianNumber(pBD.trays) + ' tray');
    if (pBD.pieces) bdParts.push(formatIndianNumber(pBD.pieces) + ' pcs');
    const esc = p.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    const limit = _partyShownCount[p.name] || 5;
    const visibleSales = p.sales.slice(0, limit);
    const hasMore = p.sales.length > limit;
    const rows = visibleSales.map(s => {
      const badges = [];
      if (s.cashAmt > 0) badges.push(`<span class="badge" style="background:var(--gbg);color:var(--grn);font-size:12.5px;padding:3px 9px">${lang === 'hi' ? 'नकद ' : 'Cash '}${formatIndianCurrency(s.cashAmt)}</span>`);
      if (s.onlineAmt > 0) badges.push(`<span class="badge" style="background:var(--tbg);color:var(--tel);font-size:12.5px;padding:3px 9px">${lang === 'hi' ? 'ऑनलाइन ' : 'Online '}${formatIndianCurrency(s.onlineAmt)}</span>`);
      if (s.udharAmt > 0) badges.push(`<span class="badge budhar" style="font-size:12.5px;padding:3px 9px">${lang === 'hi' ? 'उधार बाकी ' : 'Udhar Pending '}${formatIndianCurrency(s.udharAmt)}</span>`);

      return `<div class="ue" style="padding:8px 0">
        <div style="flex:1">
          <div style="color:var(--t2);font-size:12.5px">${formatDisplayDate(s.isoDate)} · ${s.ts}${s.vehicleNo ? ` · 🚛 <strong style="color:var(--t1)">${s.vehicleNo}</strong>` : ''}</div>
          <div style="color:var(--t1);font-size:13.5px;font-weight:600;margin-top:3px">
            ${formatIndianNumber(s.qty)} ${tName(s.type)} @ ₹${trimTrailingZeros(formatIndianNumber(s.ratePerEgg, 2))}/${lang === 'hi' ? 'अंडा' : 'egg'}
          </div>
        </div>
        <span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;flex-shrink:0">
          ${badges.join('')}
          <strong style="color:var(--acc);font-size:15px">${formatIndianCurrency(s.totalAmt)}</strong>
          <button class="ib ib-blu" onclick="viewPartySlip(${s.id})" title="${lang === 'hi' ? 'स्लिप देखें' : 'View Slip'}">🧾</button>
          <button class="ib ib-blu" onclick="openEditPartySale(${s.id})" title="${lang === 'hi' ? 'संपादित करें' : 'Edit'}">✎</button>
          <button class="ib ib-red" onclick="delPartySale(${s.id})" title="${lang === 'hi' ? 'हटाएं' : 'Delete'}">🗑</button>
        </span>
      </div>`;
    }).join('');

    const moreBtn = (hasMore || limit > 5) ? `<div style="display:flex;gap:8px;justify-content:center;padding-top:8px">
      ${hasMore ? `<button class="btn bo bsm" onclick="showMorePartyEntries('${esc}')">${lang === 'hi' ? `और दिखाएं (${p.sales.length - limit} बाकी)` : `Show more (${p.sales.length - limit} more)`}</button>` : ''}
      ${limit > 5 ? `<button class="btn bo bsm" onclick="showLessPartyEntries('${esc}')">${lang === 'hi' ? 'कम दिखाएं' : 'Show less'}</button>` : ''}
    </div>` : '';

    return `<div class="uc">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px">
        <div>
          <div class="un" style="font-size:17px">${p.name}${p.phone ? ` <span style="font-size:12.5px;font-weight:500;color:var(--t3)">📞 ${p.phone}</span>` : ''}</div>
          <div style="font-size:13px;color:var(--t2);margin-top:3px">${p.sales.length} ${lang === 'hi' ? 'बिक्री' : 'sales'} · ${bdParts.join(' + ') || '0'}</div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div style="text-align:right">
            <div style="font-family:'Baloo 2',cursive;font-size:18px;font-weight:800;color:var(--acc)">${formatIndianCurrency(p.total)}</div>
            <div style="font-size:12.5px;color:var(--t2);margin-top:2px">${lang === 'hi' ? 'नकद: ' : 'Cash: '}<strong>${formatIndianCurrency(p.cash)}</strong> | ${lang === 'hi' ? 'ऑनलाइन: ' : 'Online: '}<strong>${formatIndianCurrency(p.online)}</strong></div>
            ${p.udhar > 0 ? `<div style="margin-top:3px"><span class="badge bpend" style="font-size:13px;padding:3px 10px">${lang === 'hi' ? 'उधार बाकी: ' : 'Udhar Pending: '}${formatIndianCurrency(p.udhar)}</span></div>` : ''}
          </div>
          ${p.udhar > 0 ? `<button class="btn bpu bsm" onclick="openPartySettleModal('${esc}')">✓ ${lang === 'hi' ? 'भुगतान लें' : 'Receive Payment'}</button>` : ''}
        </div>
      </div>
      <div style="margin-top:8px;border-top:1px dashed var(--pb);padding-top:8px">${rows}${moreBtn}</div>
    </div>`;
  }).join('');
}
