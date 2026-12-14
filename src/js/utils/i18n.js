/* ============================================================
   LANGUAGE + TOAST
   ============================================================ */
function applyLang() {
  const h = lang === 'hi';
  document.querySelectorAll('.tl[data-e]').forEach(el => { el.textContent = h ? el.getAttribute('data-h') : el.getAttribute('data-e'); });
  document.getElementById('lbtn').textContent = h ? 'EN' : 'हिं';
  document.getElementById('htit').textContent = h ? 'अंडा व्यापार' : 'Anda Vyapar';
  document.getElementById('hsub').textContent = h ? 'Egg Business Manager' : 'अंडा व्यापार';
  document.getElementById('cname-hint').textContent = h ? '(वैकल्पिक)' : '(optional)';
  document.getElementById('f-all').textContent = h ? 'सभी' : 'All';
  document.getElementById('f-cash').textContent = h ? 'नकद' : 'Cash';
  const fOnline = document.getElementById('f-online'); if (fOnline) fOnline.textContent = h ? 'ऑनलाइन' : 'Online';
  const fSplit = document.getElementById('f-split'); if (fSplit) fSplit.textContent = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
  document.getElementById('f-udhar').textContent = h ? 'उधार' : 'Udhar';
  document.getElementById('f-paid').textContent = h ? 'भुगतान' : 'Paid';
  document.getElementById('clr-date').textContent = h ? 'साफ' : 'Clear';
  const slAll = document.getElementById('sl-all'), slIn = document.getElementById('sl-in'), slOut = document.getElementById('sl-out');
  if (slAll) slAll.textContent = h ? 'सभी' : 'All';
  if (slIn) slIn.textContent = h ? 'जोड़ा' : 'IN';
  if (slOut) slOut.textContent = h ? 'घटाया' : 'OUT';
  const it = document.getElementById('item-type');
  it.options[0].text = h ? 'अंडा' : 'Egg';
  it.options[1].text = h ? 'ट्रे' : 'Tray';
  it.options[2].text = h ? 'बॉक्स' : 'Box';
  const ou = document.getElementById('order-udhar');
  if (ou && ou.options.length >= 4) {
    ou.options[0].text = h ? 'नकद' : 'Cash';
    ou.options[1].text = h ? 'ऑनलाइन' : 'Online';
    ou.options[2].text = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
    ou.options[3].text = h ? 'उधार' : 'Udhar';
  }
  const eou = document.getElementById('edord-udhar');
  if (eou && eou.options.length >= 4) {
    eou.options[0].text = h ? 'नकद' : 'Cash';
    eou.options[1].text = h ? 'ऑनलाइन' : 'Online';
    eou.options[2].text = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
    eou.options[3].text = h ? 'उधार' : 'Udhar';
  }
  const spm = document.getElementById('settle-pay-mode');
  if (spm && spm.options.length >= 3) {
    spm.options[0].text = h ? 'नकद' : 'Cash';
    spm.options[1].text = h ? 'ऑनलाइन' : 'Online';
    spm.options[2].text = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
  }
  ['ps-pay-mode', 'edps-pay-mode'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.options.length >= 5) {
      el.options[0].text = h ? 'नकद' : 'Cash';
      el.options[1].text = h ? 'ऑनलाइन' : 'Online';
      el.options[2].text = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
      el.options[3].text = h ? 'उधार' : 'Udhar';
      el.options[4].text = h ? 'नकद / ऑनलाइन + उधार' : 'Cash / Online + Udhar';
    }
  });
  const pssm = document.getElementById('ps-settle-mode');
  if (pssm && pssm.options.length >= 3) {
    pssm.options[0].text = h ? 'नकद' : 'Cash';
    pssm.options[1].text = h ? 'ऑनलाइन' : 'Online';
    pssm.options[2].text = h ? 'नकद + ऑनलाइन' : 'Cash + Online';
  }
  ['ps-type', 'edps-type', 'cp-type', 'edcp-type'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.options.length >= 3) {
      el.options[0].text = h ? 'बॉक्स' : 'Box';
      el.options[1].text = h ? 'ट्रे' : 'Tray';
      el.options[2].text = h ? 'अंडा' : 'Egg';
    }
  });
}
function toggleLang() {
  lang = lang === 'en' ? 'hi' : 'en';
  applyLang();
  // applyLang() only re-labels static markup (buttons, filter pills,
  // dropdown option text). Everything rendered dynamically — order
  // rows, the stock log, the daily report, the supplier ledger — picks
  // its language at render time from bilingual ternaries inside each
  // render*() function, so switching language without re-running them
  // left those screens showing stale-language text until the next
  // unrelated re-render. Re-render everything language-sensitive here
  // so the switch is immediate everywhere, not just on static labels.
  if (typeof renderHist === 'function') renderHist();
  if (typeof renderStockLog === 'function') renderStockLog();
  if (typeof renderReport === 'function') renderReport();
  if (typeof renderCustPage === 'function') renderCustPage();
  if (typeof renderPartySales === 'function') renderPartySales();
  if (typeof renderUdhar === 'function') renderUdhar();
  if (typeof renderStock === 'function') renderStock();
  if (typeof updateAccountUI === 'function') updateAccountUI();
  if (typeof onUdharChg === 'function') onUdharChg();
  svSync();
}

function toast(m, t) {
  const el = document.getElementById('toast');
  el.textContent = m; el.className = 'toast show ' + (t || 'ti');
  clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2600);
}
