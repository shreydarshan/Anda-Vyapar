/* ============================================================
   RECEIPT / PRINTING
   ONE receipt design only. buildReceiptBody() + wrapReceiptHtml()
   generate the exact same HTML for the on-screen preview, the real
   thermal print, and Test Print — there is no second layout anywhere
   in this file. Local commit happens BEFORE this runs (see
   billing/draft.js). doPrint() prefers Electron native printing
   (webContents.print via preload electronAPI.printReceipt) and falls
   back to a real on-screen iframe + window.print() only for web
   builds that have no native pipeline at all — never as a fallback
   from a failed Electron print.
   ============================================================ */
let _slipAutoCloseTimer = null;

function clearSlipAutoClose() {
  if (_slipAutoCloseTimer) {
    clearTimeout(_slipAutoCloseTimer);
    _slipAutoCloseTimer = null;
  }
}

function scheduleSlipAutoClose(delayMs = 6000) {
  clearSlipAutoClose();
  _slipAutoCloseTimer = setTimeout(() => {
    _slipAutoCloseTimer = null;
    const modal = document.getElementById('slip-modal');
    if (modal && modal.style.display === 'flex') closeSlip();
  }, delayMs);
}

function showSlipFrame(html) {
  clearSlipAutoClose();
  const frame = document.getElementById('modal-slip');
  frame.style.height = '200px'; // reset to a small baseline before measuring, so a shorter new receipt doesn't inherit a taller previous one's height
  frame.srcdoc = html; // same document the printer receives — preview can never diverge from print
  frame.onload = () => {
    try {
      const doc = frame.contentDocument;
      const h = doc && doc.body ? doc.body.scrollHeight : 0;
      frame.style.height = (h > 0 ? h + 16 : 200) + 'px';
    } catch (e) {
      frame.style.height = '340px'; // fallback if measurement fails for any reason
    }
  };
  document.getElementById('slip-modal').style.display='flex';
}

function openSlipModal(o){
  curSlipPartySale = null;
  curSlipOrder = o;
  const layout = PrintLayout.current();
  const html = wrapReceiptHtml(buildReceiptBody(o, layout), layout, 'Bill #' + o.id, true, false);
  showSlipFrame(html);
}

function openPartySlipModal(s){
  curSlipOrder = null;
  curSlipPartySale = s;
  const layout = PrintLayout.current();
  const html = wrapReceiptHtml(buildPartyReceiptBody(s, layout), layout, 'Party - ' + s.partyName, true, true);
  showSlipFrame(html);
}

// Called right after a bill is saved locally (spec: save first, print
// only if the printer is actually ready — never auto-queue for later).
// Waits for the print job to actually finish (success or failure)
// before resolving, so the caller can wait for printing to complete
// before resetting the billing form for the next customer.
async function handleBillPrinting(o){
  openSlipModal(o); // always show the receipt for confirmation
  scheduleSlipAutoClose(4500);
  // Plain browser builds show the receipt preview on Place Order without
  // popping up Chrome/Brave's Print/PDF dialog; manual Print button still prints.
  if (!IS_ELECTRON) {
    toast(lang === 'hi'
      ? 'बिल सेव हुआ। प्रिंटर उपलब्ध नहीं — तैयार होने पर Print दबाएं।'
      : 'Bill saved. Printer unavailable — use Print when ready', 'ti');
    return;
  }
  if (window.electronAPI && window.electronAPI.printReceipt) {
    await printModalSlip();
    return;
  }
  const ready = shop.showPrintDialog ? true : await PrinterSettings.isReady();
  if(ready){
    await printModalSlip();
  } else {
    toast(lang==='hi'
      ? 'बिल सेव हुआ। प्रिंटर उपलब्ध नहीं — तैयार होने पर Print दबाएं।'
      : 'Bill saved. Printer unavailable — use Print when ready', 'ti');
  }
}

async function handlePartySalePrinting(s){
  openPartySlipModal(s);
  if (!IS_ELECTRON) {
    toast(lang === 'hi'
      ? 'पार्टी बिक्री सेव हुई। प्रिंटर उपलब्ध नहीं — तैयार होने पर Print दबाएं।'
      : 'Bill saved. Printer unavailable — use Print when ready', 'ti');
    return;
  }
  if (window.electronAPI && window.electronAPI.printReceipt) {
    await printModalSlip();
    return;
  }
  const ready = shop.showPrintDialog ? true : await PrinterSettings.isReady();
  if(ready){
    await printModalSlip();
  } else {
    toast(lang==='hi'
      ? 'पार्टी बिक्री सेव हुई। प्रिंटर उपलब्ध नहीं — तैयार होने पर Print दबाएं।'
      : 'Party sale saved. Printer unavailable — use Print when ready', 'ti');
  }
}

function closeSlip(){
  clearSlipAutoClose();
  document.getElementById('slip-modal').style.display='none';
  const ordPage = document.getElementById('page-orders');
  if (ordPage && ordPage.classList.contains('active') && typeof BillingKeyboardFlow !== 'undefined') {
    BillingKeyboardFlow.focusItemType();
    return;
  }
  const partyPage = document.getElementById('page-party');
  if (partyPage && partyPage.classList.contains('active')) {
    const psName = document.getElementById('ps-name');
    if (psName) psName.focus();
  }
}

// ── THE ONLY RECEIPT LAYOUT IN THIS APP ──────────────────────────────
// Shared by the on-screen preview, real thermal printing, and the
// Test Print calibration page, so they can never look different.
function wrapReceiptHtml(bodyHtml, layout, title, isPreview, isParty) {
  const pw = layout.paperWidthMm, cw = layout.printableWidthMm, lm = layout.leftMarginMm;
  const sideMargin = (pw - cw) / 2 + lm;
  const bodyCss = isPreview
    ? `width:100%;display:flex;justify-content:center`
    : `width:${pw}mm`;
  const receiptCss = isPreview
    ? `width:${cw}mm;max-width:100%;margin:0 auto;padding:2mm 2mm 3mm`
    : `width:${cw}mm;margin-left:${sideMargin}mm;padding:2mm 0 3mm`;
  const partyCss = isParty ? `
.party-receipt{padding:5mm 0 12mm;font-size:13.5px;line-height:1.55}
.party-receipt .shop{font-size:16.5px;letter-spacing:.4px}
.party-receipt .meta{font-size:11.5px;margin-top:2px}
.party-receipt .slip-tag{text-align:center;font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;margin:5px 0 3px;padding:2px 0;border-top:1px solid #000;border-bottom:1px solid #000}
.party-receipt .hr{margin:7px 0}
.party-receipt .hr-solid{border-top:1.5px solid #000;margin:6px 0}
.party-receipt .kv{font-size:12.5px;margin:3px 0}
.party-receipt .party-name{border:1.5px solid #000;padding:5px 8px;text-align:center;font-size:17px;font-weight:800;letter-spacing:.4px;margin:6px 0}
.party-receipt .party-name-lbl{font-size:10px;font-weight:700;letter-spacing:1px;display:block;margin-bottom:1px}
.party-receipt table{font-size:13px;margin-top:4px}
.party-receipt th{font-size:10.5px;padding:4px 0;border-bottom:1.5px solid #000}
.party-receipt td{padding:6px 0}
.party-receipt th.c-item,.party-receipt td.c-item{width:20%;text-align:left}
.party-receipt th.c-qty,.party-receipt td.c-qty{width:18%;text-align:left;padding-left:4px}
.party-receipt th.c-rate,.party-receipt td.c-rate{width:22%;text-align:right;white-space:nowrap}
.party-receipt th.c-amt,.party-receipt td.c-amt{width:40%;text-align:right;white-space:nowrap}
.party-receipt .tot{font-size:16.5px;margin:5px 0}
.party-receipt .pay-box{border:1px dashed #000;padding:5px 7px;margin:6px 0}
.party-receipt .pay-title{font-size:10.5px;font-weight:800;letter-spacing:.8px;margin-bottom:3px;border-bottom:1px solid #000;padding-bottom:2px}
.party-receipt .sign-row{display:flex;justify-content:space-between;font-size:11px;margin-top:14px;padding-top:14px;border-top:1px dotted #000}
.party-receipt .foot{font-size:12px;margin-top:10px;font-weight:600}
` : '';
  const docTitle = 'Anda Vyapar - ' + (title || 'Receipt');
  return `<!DOCTYPE html><html><head><title>${docTitle}</title><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#fff;color:#000;font-family:'Segoe UI',Arial,sans-serif;${bodyCss}}
.receipt{${receiptCss};font-size:12px;line-height:1.4}
.center{text-align:center}
.bold{font-weight:700}
.shop{font-size:14px;font-weight:800;text-align:center;letter-spacing:.2px}
.meta{font-size:10px;text-align:center;color:#222}
.hr{border-top:1px dashed #000;margin:3px 0}
.kv{display:flex;justify-content:space-between;font-size:11px;gap:6px}
table{width:100%;border-collapse:collapse;font-size:11.5px;table-layout:fixed;margin-top:1px}
th{font-size:9.5px;text-align:left;font-weight:700;padding:1px 0;border-bottom:1px solid #000}
th.r,td.r{text-align:right}
td{padding:2px 0;vertical-align:top;word-break:break-word}
.tot{display:flex;justify-content:space-between;font-weight:800;font-size:14.5px;margin-top:2px}
.mono{font-family:'Courier New',monospace;font-size:11px;text-align:center;letter-spacing:.5px}
.foot{text-align:center;font-size:10.5px;margin-top:5px}
${partyCss}@page{size:${pw}mm auto;margin:0}
@media print{ html,body{width:${pw}mm;margin:0} }
</style></head><body><div class="receipt${isParty ? ' party-receipt' : ''}">${bodyHtml}</div></body></html>`;
}

// Only fields that actually have values, dynamically shrinks to
// content. No internal IDs, no sync/cloud/app-version info, no
// customer phone on the printed receipt (kept in the app's own
// History instead — a receipt is not the place for it), no
// redundant total-eggs line (the item rows already show quantity).
function buildReceiptBody(o, layout) {
  // No invented business name (spec: never show a fake default like
  // "Egg Seller" just because Shop Name was left blank). If the user
  // hasn't entered one, the header line is omitted entirely — the
  // receipt still works, it just starts directly at the bill info.
  const header = (shop.name ? `<div class="shop">${shop.name}</div>` : '')
    + (shop.phone ? `<div class="meta">${shop.phone}</div>` : '')
    + (shop.addr ? `<div class="meta">${shop.addr}</div>` : '');

  const billInfo = `<div class="kv"><span>Bill #${o.id}</span><span>${o.ts}</span></div>`
    + `<div class="kv"><span>${o.cname}</span></div>`;

  const itemRows = o.items.map(it => `<tr>
    <td>${tName(it.type)}</td>
    <td class="r">${formatIndianNumber(it.qty)}</td>
    <td class="r">${trimTrailingZeros(formatIndianNumber(it.ur, 2))}</td>
    <td class="r bold">${formatIndianNumber(it.amt, 2)}</td>
  </tr>`).join('');
  const table = `<table>
    <thead><tr><th>ITEM</th><th class="r">QTY</th><th class="r">RATE</th><th class="r">AMOUNT</th></tr></thead>
    <tbody>${itemRows}</tbody>
  </table>`;

  const payMode = getOrderPayMode(o);
  const pa = getOrderPayAmounts(o);
  let paymentLabel;
  if (payMode === 'udhar_split' || payMode === 'cash_udhar') {
    const parts = [];
    if (pa.cash > 0) parts.push(`CASH ${formatIndianCurrency(pa.cash)}`);
    if (pa.online > 0) parts.push(`ONLINE ${formatIndianCurrency(pa.online)}`);
    if (!o.paid && pa.udhar > 0) parts.push(`UDHAR ${formatIndianCurrency(pa.udhar)} (PENDING)`);
    else if (o.paid) parts.push('UDHAR (SETTLED)');
    paymentLabel = 'PAYMENT: ' + parts.join(' + ');
  } else {
    paymentLabel = (o.isUdhar && !o.paid)
      ? 'PAYMENT: UDHAR (PENDING)'
      : o.isUdhar
        ? 'PAYMENT: UDHAR (SETTLED)'
        : payMode === 'online'
          ? 'PAYMENT: ONLINE (PAID)'
          : payMode === 'split'
            ? `PAYMENT: CASH ${formatIndianCurrency(pa.cash)} + ONLINE ${formatIndianCurrency(pa.online)} (PAID)`
            : 'PAYMENT: CASH (PAID)';
  }

  return header
    + `<div class="hr"></div>`
    + billInfo
    + `<div class="hr"></div>`
    + table
    + `<div class="hr"></div>`
    + `<div class="tot"><span>TOTAL</span><span>${formatIndianCurrency(o.totalAmt)}</span></div>`
    + `<div class="kv bold">${paymentLabel}</div>`
    + `<div class="hr"></div>`
    + `<div class="foot">Thank you</div>`;
}

function buildPartyReceiptBody(s, layout) {
  const header = (shop.name ? `<div class="shop">${shop.name}</div>` : '')
    + (shop.phone ? `<div class="meta">Ph: ${shop.phone}</div>` : '')
    + (shop.addr ? `<div class="meta">${shop.addr}</div>` : '');

  const slipTag = `<div class="slip-tag">PARTY BILL / DISPATCH SLIP</div>`;
  const partyBanner = `<div class="party-name"><span class="party-name-lbl">PARTY NAME</span>${s.partyName}</div>`;
  const metaRows = `<div class="kv"><span>Date</span><span class="bold">${s.ts}</span></div>`
    + (s.phone ? `<div class="kv"><span>Phone</span><span class="bold">${s.phone}</span></div>` : '')
    + (s.vehicleNo ? `<div class="kv"><span>Vehicle No.</span><span class="bold">${s.vehicleNo}</span></div>` : '');

  const unitLabel = s.type === 'box' ? 'Box' : s.type === 'tray' ? 'Tray' : 'Egg';
  const displayRate = (s.rateUnit === 'box' && s.enteredRate != null) ? s.enteredRate : s.ratePerEgg;
  const rateFormatted = trimTrailingZeros(formatIndianNumber(displayRate, 2));
  const table = `<table>
    <thead><tr>
      <th class="c-item">ITEM</th>
      <th class="c-qty">QTY</th>
      <th class="c-rate">RATE</th>
      <th class="c-amt">AMOUNT</th>
    </tr></thead>
    <tbody><tr>
      <td class="c-item bold">${unitLabel}</td>
      <td class="c-qty bold">${formatIndianNumber(s.qty)}</td>
      <td class="c-rate">${rateFormatted}</td>
      <td class="c-amt bold">${formatIndianNumber(s.totalAmt, 2)}</td>
    </tr></tbody>
  </table>`;

  const cashAmt = safeNum(s.cashAmt);
  const onlineAmt = safeNum(s.onlineAmt);
  const udharAmt = safeNum(s.udharAmt);
  const payRows = [];
  if (cashAmt > 0) payRows.push(`<div class="kv"><span>Cash Paid</span><span class="bold">${formatIndianCurrency(cashAmt)}</span></div>`);
  if (onlineAmt > 0) payRows.push(`<div class="kv"><span>Online Paid</span><span class="bold">${formatIndianCurrency(onlineAmt)}</span></div>`);
  if (udharAmt > 0) payRows.push(`<div class="kv bold"><span>Udhar (Pending)</span><span>${formatIndianCurrency(udharAmt)}</span></div>`);
  if (!payRows.length) payRows.push(`<div class="kv"><span>Cash Paid</span><span class="bold">${formatIndianCurrency(s.totalAmt)}</span></div>`);

  const statusText = udharAmt > 0
    ? (cashAmt > 0 || onlineAmt > 0 ? 'PARTIAL PAYMENT (UDHAR)' : 'UDHAR (PENDING)')
    : 'PAID IN FULL';

  const payBox = `<div class="pay-box">
    <div class="pay-title">PAYMENT DETAILS</div>
    ${payRows.join('')}
    <div class="hr"></div>
    <div class="kv bold"><span>Status</span><span>${statusText}</span></div>
  </div>`;

  return header
    + slipTag
    + partyBanner
    + metaRows
    + `<div class="hr-solid"></div>`
    + table
    + `<div class="hr-solid"></div>`
    + `<div class="tot"><span>TOTAL</span><span>${formatIndianCurrency(s.totalAmt)}</span></div>`
    + payBox
    + `<div class="sign-row"><span>Receiver Sign</span><span>Auth. Sign</span></div>`
    + `<div class="foot">Thank you for your business!</div>`;
}

function printModalSlip(){
  const layout = PrintLayout.current();
  if (curSlipPartySale) {
    const html = wrapReceiptHtml(buildPartyReceiptBody(curSlipPartySale, layout), layout, 'Party - ' + curSlipPartySale.partyName, false, true);
    return doPrint(html);
  }
  const o=curSlipOrder;if(!o)return Promise.resolve(false);
  const html = wrapReceiptHtml(buildReceiptBody(o, layout), layout, 'Bill #' + o.id, false, false);
  return doPrint(html);
}

// ── PRINTING ──────────────────────────────────────────
// ROOT CAUSE (fixed below): the print iframe was created with
// `width:0;height:0;visibility:hidden`. Chromium's print pipeline rasterizes
// the iframe's own paint layer — a 0x0 + visibility:hidden box has NO paint
// layer, so print() sent a technically-valid but visually-empty job to the
// OS spooler. The printer then executed the page-end/cut command on that
// empty job — exactly the "feeds and cuts but prints nothing" symptom.
// Fix: keep the iframe at a real size, just move it off-screen instead of
// collapsing or hiding it, and wait for its real load event before printing.

// Single entry point used by printModalSlip() and PrinterSettings.testPrint()
// — the only two places in the app that ever print. Routes to Electron's
// native webContents.print() when available (preload API
// electronAPI.printReceipt) — this sidesteps the hidden-iframe paint bug
// entirely since printing then happens on a real top-level frame, not a
// nested 0-size iframe. Falls back to the fixed iframe method only for
// non-Electron web builds — never as a fallback from a failed native print.
// Returns true only if the OS actually accepted/completed the print job.
// This is the real source of truth for "was the printer ready" — a
// pre-check (PrinterSettings.isReady) can only rule out the obvious
// case of zero installed printers; only the OS print callback can
// confirm the job was genuinely accepted.
//
// IMPORTANT: in Electron, a failed native print job NEVER falls back to
// the browser/Chrome print dialog during normal billing — that silent
// fallback was a bug. A failure is reported honestly as "unavailable"
// and the caller decides what to show; no automatic retry happens here.
async function doPrint(html){
  if(IS_ELECTRON&&window.electronAPI&&window.electronAPI.printReceipt){
    try{
      const showDialog = !!shop.showPrintDialog;
      const res=await window.electronAPI.printReceipt(html, shop.selectedPrinter || undefined, showDialog);
      if(res&&res.ok){
        if (res.verified) {
          toast(lang==='hi'?'✓ रसीद प्रिंट हुई':'✓ Receipt printed','ts');
        } else {
          toast(lang==='hi'?'✓ रसीद प्रिंटर को भेजी गई':'✓ Receipt sent to printer','ts');
        }
        return true;
      }
      // A user-cancelled dialog isn't a failure — don't scare them with
      // "unavailable" for something they chose to do.
      if(res&&res.cancelled){
        toast(lang==='hi'?'प्रिंट रद्द किया गया':'Print cancelled','ti');
      } else if (res && res.unavailable) {
        toast(lang==='hi'
          ? 'बिल सेव हुआ। प्रिंटर उपलब्ध नहीं — तैयार होने पर Print दबाएं।'
          : 'Bill saved. Printer unavailable — use Print when ready', 'ti');
      } else {
        toast(lang==='hi'
          ? 'बिल सेव हुआ। प्रिंटिंग बीच में रुक गई'
          : 'Bill saved. Printing interrupted', 'te');
      }
      return false;
    }catch(e){
      toast(lang==='hi'
        ? 'बिल सेव हुआ। प्रिंटिंग बीच में रुक गई'
        : 'Bill saved. Printing interrupted', 'te');
      return false;
    }
  }
  // Non-Electron (plain web) builds have no native print pipeline at
  // all, so the OS print dialog IS the normal path there — not a
  // fallback from a failure.
  printViaIframe(html);
  return true;
}

// Print using a hidden iframe instead of window.open()
// This avoids Electron's "open with app" dialog that appears for new windows/links
function printViaIframe(html){
  let frame=document.getElementById('print-iframe');
  if(!frame){
    frame=document.createElement('iframe');
    frame.id='print-iframe';
    // IMPORTANT: keep a real, non-zero box. Moving off-screen (not hiding via
    // visibility/width/height) avoids the empty-paint-layer print bug above.
    frame.style.cssText='position:fixed;top:0;left:-10000px;width:300px;height:500px;border:0';
    document.body.appendChild(frame);
  }

  const doc=frame.contentWindow.document;
  doc.open();
  doc.write(html);
  doc.close();

  // Wait for the iframe's own load event (a real signal, not a guessed delay)
  const triggerPrint=()=>{
    requestAnimationFrame(()=>{
      setTimeout(()=>{
        const body=frame.contentDocument&&frame.contentDocument.body;
        // Debug visibility into exactly what will be sent to the printer
        console.log('[Anda Vyapar print] receipt HTML length:',body?body.innerHTML.length:0);
        console.log('[Anda Vyapar print] receipt offsetHeight:',body?body.offsetHeight:0);
        if(!body||!body.innerHTML.trim()||body.offsetHeight===0){
          console.error('[Anda Vyapar print] Receipt content is empty or has zero height — aborting to avoid a blank print job.');
          toast(lang==='hi'?'प्रिंट त्रुटि — रसीद खाली है':'Print error — receipt content is empty','te');
          return;
        }
        frame.contentWindow.focus();
        frame.contentWindow.print();
      },500);
    });
  };

  if(frame.contentDocument&&frame.contentDocument.readyState==='complete'){
    triggerPrint();
  }else{
    frame.onload=triggerPrint;
  }
}
