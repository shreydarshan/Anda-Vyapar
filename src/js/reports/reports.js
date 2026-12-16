/* ============================================================
   REPORTS
   ============================================================ */
function renderReport(){
  const em=document.getElementById('rp-empty'),el=document.getElementById('rp-list');
  const hasPartySales = Array.isArray(partySales) && partySales.length > 0;
  if(!orders.length && !hasPartySales){em.style.display='block';el.innerHTML='';
    ['rp-days','rp-box','rp-tray','rp-piece'].forEach(id=>document.getElementById(id).textContent=0);
    document.getElementById('rp-rev').textContent='₹0';return;}
  em.style.display='none';
  const dm={};
  const ensureDay = (dk) => {
    if(!dm[dk])dm[dk]={orders:[],partySales:[],eggs:0,amt:0,paid:0,cash:0,online:0,settled:0,pend:0};
    return dm[dk];
  };
  orders.forEach(o=>{
    const d = ensureDay(o.isoDate||'Unknown');
    d.orders.push(o);d.eggs+=safeNum(o.totalEggs);d.amt+=safeNum(o.totalAmt);
    const pa=getOrderPayAmounts(o);
    d.cash+=pa.cash; d.online+=pa.online;
    if(o.isUdhar&&o.paid) d.settled+=safeNum(o.udharAmt!=null?o.udharAmt:o.totalAmt);
    if(o.paid) d.paid+=safeNum(o.totalAmt);
    else { d.paid+=pa.cash+pa.online; d.pend+=pa.udhar; }
  });
  (partySales||[]).forEach(s=>{
    const d = ensureDay(s.isoDate||'Unknown');
    d.partySales.push(s);
    d.eggs+=safeNum(s.eggs);
    d.amt+=safeNum(s.totalAmt);
    d.cash+=safeNum(s.cashAmt);
    d.online+=safeNum(s.onlineAmt);
    d.pend+=safeNum(s.udharAmt);
    d.paid+=Math.max(0, safeNum(s.totalAmt) - safeNum(s.udharAmt));
  });
  const days=Object.keys(dm).sort((a,b)=>b.localeCompare(a));
  const te=orders.reduce((s,o)=>s+safeNum(o.totalEggs),0)+(partySales||[]).reduce((s,x)=>s+safeNum(x.eggs),0);
  const ta=orders.reduce((s,o)=>s+safeNum(o.totalAmt),0)+(partySales||[]).reduce((s,x)=>s+safeNum(x.totalAmt),0);
  const tBD=eggBD(te);
  document.getElementById('rp-days').textContent=days.length;
  document.getElementById('rp-box').innerHTML=formatExpandableNumber(tBD.boxes);
  document.getElementById('rp-tray').innerHTML=formatExpandableNumber(tBD.trays);
  document.getElementById('rp-piece').innerHTML=formatExpandableNumber(tBD.pieces);
  document.getElementById('rp-rev').innerHTML=formatExpandableCurrency(ta);
  // Don't dump every day a business has ever traded into the DOM at
  // once — each day's detail body is collapsed by default already,
  // but the header row itself still renders per day, and that adds
  // up over months/years of history. Show the most recent
  // `reportDaysShown` days; a "Show all" link reveals the rest on
  // demand instead of loading it unconditionally.
  const visibleDays=days.slice(0,reportDaysShown);
  el.innerHTML=visibleDays.map(dk=>{
    const d=dm[dk];const dBD=eggBD(d.eggs);
    const bpArr=[];if(dBD.boxes)bpArr.push('<strong>'+formatIndianNumber(dBD.boxes)+'</strong> box sold');if(dBD.trays)bpArr.push('<strong>'+formatIndianNumber(dBD.trays)+'</strong> tray sold');if(dBD.pieces)bpArr.push('<strong>'+formatIndianNumber(dBD.pieces)+'</strong> pcs sold');
    const orows=d.orders.map(o=>{
      const ob=o.boxes!==undefined?o:eggBD(o.totalEggs);
      const obP=[];if(ob.boxes)obP.push(formatIndianNumber(ob.boxes)+'bx');if(ob.trays)obP.push(formatIndianNumber(ob.trays)+'tr');if(ob.pieces)obP.push(formatIndianNumber(ob.pieces)+'pc');
      const typeBadge=formatOrderPayBadge(o,true);
      return`<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--bdr);font-size:12px;flex-wrap:wrap;gap:4px">
        <span style="color:var(--t2)">#${o.id} <strong>${o.cname}</strong> — ${o.items.map(it=>formatIndianNumber(it.qty)+' '+tName(it.type)).join(', ')} (${obP.join('+')||'0'}) ${typeBadge}</span>
        <span style="font-weight:700;color:var(--acc)">${formatIndianCurrency(o.totalAmt)}</span>
      </div>`;
    }).join('');
    const prows=(d.partySales||[]).map(s=>{
      const sbP=[];if(s.boxes)sbP.push(formatIndianNumber(s.boxes)+'bx');if(s.trays)sbP.push(formatIndianNumber(s.trays)+'tr');if(s.pieces)sbP.push(formatIndianNumber(s.pieces)+'pc');
      const pParts = [];
      if (s.cashAmt > 0) pParts.push((lang==='hi'?'नकद ':'Cash ')+formatIndianCurrency(s.cashAmt));
      if (s.onlineAmt > 0) pParts.push((lang==='hi'?'ऑनलाइन ':'Online ')+formatIndianCurrency(s.onlineAmt));
      if (s.udharAmt > 0) pParts.push((lang==='hi'?'उधार ':'Udhar ')+formatIndianCurrency(s.udharAmt));
      const pLbl = pParts.join(' + ') || (lang==='hi'?'नकद':'Cash');
      const pColor = s.udharAmt > 0 ? 'background:var(--pbg);color:var(--pur)' : s.paymentMode === 'cash' ? 'background:var(--gbg);color:var(--grn)' : 'background:var(--tbg);color:var(--tel)';
      const pBadge = `<span style="background:var(--ambg);color:var(--amb);padding:1px 6px;border-radius:10px;font-size:10px;font-weight:700">${lang==='hi'?'पार्टी':'Party'}</span> <span style="${pColor};padding:1px 6px;border-radius:10px;font-size:10px;font-weight:700">${pLbl}</span>`;
      return`<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--bdr);font-size:12px;flex-wrap:wrap;gap:4px">
        <span style="color:var(--t2)"><strong>${s.partyName}</strong>${s.vehicleNo?` (${s.vehicleNo})`:''} — ${formatIndianNumber(s.qty)} ${tName(s.type)} @ ₹${trimTrailingZeros(formatIndianNumber(s.ratePerEgg, 2))}/${lang==='hi'?'अंडा':'egg'} (${sbP.join('+')||'0'}) ${pBadge}</span>
        <span style="font-weight:700;color:var(--acc)">${formatIndianCurrency(s.totalAmt)}</span>
      </div>`;
    }).join('');
    const totalCount = d.orders.length + (d.partySales||[]).length;
    return`<div class="rd">
      <div class="rdh" onclick="this.nextElementSibling.classList.toggle('open')">
        <span>${formatDisplayDate(dk)} — ${totalCount} ${lang==='hi'?'बिक्री':'sales'} — ${bpArr.join(' + ')||'0'}</span>
        <span style="color:var(--acc)">${formatExpandableCurrency(d.amt)} ▾</span>
      </div>
      <div class="rdb">
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:7px;margin-bottom:.75rem">
          <div style="background:var(--gbg);border-radius:7px;padding:.5rem .75rem"><div style="font-size:11px;color:var(--grn);font-weight:600">${lang==='hi'?'नकद':'Cash'}</div><div style="font-family:'Baloo 2',cursive;font-weight:800;color:var(--grn)">${formatIndianCurrency(d.cash)}</div></div>
          <div style="background:var(--tbg);border-radius:7px;padding:.5rem .75rem"><div style="font-size:11px;color:var(--tel);font-weight:600">${lang==='hi'?'ऑनलाइन':'Online'}</div><div style="font-family:'Baloo 2',cursive;font-weight:800;color:var(--tel)">${formatIndianCurrency(d.online)}</div></div>
          <div style="background:var(--pbg);border-radius:7px;padding:.5rem .75rem"><div style="font-size:11px;color:var(--pur);font-weight:600">${lang==='hi'?'उधार':'Udhar'}</div><div style="font-family:'Baloo 2',cursive;font-weight:800;color:var(--pur)">${formatIndianCurrency(d.pend)}</div>${d.settled>0?`<div style="font-size:10px;color:var(--grn)">${lang==='hi'?'चुकाया: ':'Settled: '}${formatIndianCurrency(d.settled)}</div>`:''}</div>
          <div style="background:var(--s2);border-radius:7px;padding:.5rem .75rem"><div style="font-size:11px;color:var(--t2);font-weight:600">${lang==='hi'?'बिका':'Sold'}</div><div style="font-family:'Baloo 2',cursive;font-weight:800;color:var(--t1);font-size:12px">${bpArr.join('+').replace(/<[^>]+>/g,'')||'0'}</div></div>
        </div>
        ${orows}${prows}
      </div>
    </div>`;
  }).join('');
  if(days.length>reportDaysShown){
    el.innerHTML+=`<div style="text-align:center;padding:.75rem">
      <button class="btn bo bsm" onclick="reportDaysShown+=30;renderReport()">${lang==='hi'?`और दिखाएं (${days.length-reportDaysShown} बाकी)`:`Show more (${days.length-reportDaysShown} more days)`}</button>
    </div>`;
  }
}

// ── CUSTOMER LEDGER ───────────────────────────────────
// Rate is ALWAYS per egg. Total = eggs × rate_per_egg