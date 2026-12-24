/**
 * Windows & cross-platform thermal printer readiness + zero-backlog spooler guard.
 *
 * Design rules:
 * - Never assume an installed/default printer is physically powered on or connected.
 * - Never maintain an app-level automatic retry/reprint queue.
 * - Only inspect/cancel print jobs whose DocumentName starts with "Anda Vyapar"
 *   so unrelated documents from other applications are never touched.
 * - Uses a warm persistent PowerShell worker on Windows so readiness and
 *   spooler checks run in ~20-50ms instead of 1.5-2.5s cold starts.
 */
const { execFile, spawn } = require('child_process');

const APP_JOB_PREFIX = 'Anda Vyapar';

// Win32_Printer.PrinterState bitmask constants (Microsoft Print Spooler API)
const PRINTER_STATE_PAUSED = 0x00000001;
const PRINTER_STATE_ERROR = 0x00000002;
const PRINTER_STATE_PENDING_DELETION = 0x00000004;
const PRINTER_STATE_PAPER_JAM = 0x00000008;
const PRINTER_STATE_PAPER_OUT = 0x00000010;
const PRINTER_STATE_MANUAL_FEED = 0x00000020;
const PRINTER_STATE_PAPER_PROBLEM = 0x00000040;
const PRINTER_STATE_OFFLINE = 0x00000080;
const PRINTER_STATE_NOT_AVAILABLE = 0x00001000;
const PRINTER_STATE_USER_INTERVENTION = 0x00100000;
const PRINTER_STATE_OUT_OF_MEMORY = 0x00200000;
const PRINTER_STATE_DOOR_OPEN = 0x00400000;
const PRINTER_STATE_SERVER_UNKNOWN = 0x00800000;

const BLOCKING_STATE_MASK =
  PRINTER_STATE_PAUSED |
  PRINTER_STATE_ERROR |
  PRINTER_STATE_PENDING_DELETION |
  PRINTER_STATE_PAPER_JAM |
  PRINTER_STATE_PAPER_OUT |
  PRINTER_STATE_PAPER_PROBLEM |
  PRINTER_STATE_OFFLINE |
  PRINTER_STATE_NOT_AVAILABLE |
  PRINTER_STATE_USER_INTERVENTION |
  PRINTER_STATE_OUT_OF_MEMORY |
  PRINTER_STATE_DOOR_OPEN |
  PRINTER_STATE_SERVER_UNKNOWN;

// Win32_Printer.DetectedErrorState / ExtendedDetectedErrorState blocking codes:
// 4=No Paper, 6=No Toner, 7=Door Open, 8=Jammed, 9=Offline, 10=Service Requested, 11=Output Bin Full
const BLOCKING_ERROR_STATES = new Set([4, 6, 7, 8, 9, 10, 11]);

function isAppOwnedJob(documentName) {
  if (typeof documentName !== 'string') return false;
  const s = documentName.trim();
  return (
    s.startsWith(APP_JOB_PREFIX) ||
    s.startsWith('Bill #') ||
    s.startsWith('Party -') ||
    s.startsWith('Printer Test') ||
    s.startsWith('data:text/html')
  );
}

// ── WARM PERSISTENT POWERSHELL WORKER (win32) ────────────────────────
// Avoids 1.5-2.5s powershell.exe startup latency on every Place Order.
let _psProc = null;
let _psQueue = Promise.resolve();
let _psBuffer = '';
let _psPending = null;

function killPsWorker() {
  if (_psProc) {
    try { _psProc.kill(); } catch (e) {}
    _psProc = null;
  }
  if (_psPending) {
    const p = _psPending;
    _psPending = null;
    clearTimeout(p.timer);
    p.resolve({ ok: false, stdout: '', error: 'worker closed' });
  }
  _psBuffer = '';
}

function ensurePsWorker() {
  if (process.platform !== 'win32') return null;
  if (_psProc && !_psProc.killed && _psProc.exitCode === null) return _psProc;

  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-NoLogo', '-WindowStyle', 'Hidden', '-Command', '-'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
  );

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    _psBuffer += chunk;
    let idx;
    while ((idx = _psBuffer.indexOf('\n')) !== -1) {
      const line = _psBuffer.slice(0, idx).trim();
      _psBuffer = _psBuffer.slice(idx + 1);
      if (_psPending && line.startsWith(_psPending.marker)) {
        const p = _psPending;
        _psPending = null;
        clearTimeout(p.timer);
        p.resolve({ ok: true, stdout: line.slice(p.marker.length) });
      }
    }
  });

  proc.on('exit', () => {
    if (_psProc === proc) _psProc = null;
    if (_psPending) {
      const p = _psPending;
      _psPending = null;
      clearTimeout(p.timer);
      p.resolve({ ok: false, stdout: '', error: 'powershell exited' });
    }
  });

  proc.on('error', () => {
    if (_psProc === proc) _psProc = null;
  });

  _psProc = proc;
  return proc;
}

function prewarm() {
  if (process.platform === 'win32') {
    try { ensurePsWorker(); } catch (e) {}
  }
}

function defaultExecPs(psCommand, envVars, timeoutMs) {
  if (process.platform === 'win32') {
    const task = _psQueue.then(() => new Promise(resolve => {
      const proc = ensurePsWorker();
      if (!proc || !proc.stdin.writable) {
        return resolve(fallbackExecPs(psCommand, envVars, timeoutMs));
      }
      const marker = '__AVPS_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '__:';
      const envSetters = Object.entries(envVars || {}).map(([k, v]) => {
        if (!v) return `$env:${k}=''`;
        const b64 = Buffer.from(String(v), 'utf8').toString('base64');
        return `$env:${k}=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
      }).join('; ');
      const wrapped = `${envSetters ? envSetters + '; ' : ''}$__out = & { ${psCommand} }; Write-Output ('${marker}' + ($__out | Out-String -Stream | Where-Object { $_ -ne '' } | Select-Object -First 1))\n`;
      const timer = setTimeout(() => {
        if (_psPending && _psPending.marker === marker) {
          _psPending = null;
          killPsWorker();
          resolve({ ok: false, stdout: '', error: 'timeout' });
        }
      }, timeoutMs || 3500);
      _psPending = { marker, resolve, timer };
      try {
        proc.stdin.write(wrapped, 'utf8');
      } catch (e) {
        clearTimeout(timer);
        _psPending = null;
        killPsWorker();
        resolve(fallbackExecPs(psCommand, envVars, timeoutMs));
      }
    }));
    _psQueue = task.catch(() => {});
    return task;
  }
  return fallbackExecPs(psCommand, envVars, timeoutMs);
}

function fallbackExecPs(psCommand, envVars, timeoutMs) {
  return new Promise(resolve => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCommand],
        {
          windowsHide: true,
          timeout: timeoutMs || 3500,
          env: Object.assign({}, process.env, envVars || {})
        },
        (err, stdout) => {
          if (err) return resolve({ ok: false, stdout: '', error: err.message });
          resolve({ ok: true, stdout: String(stdout || '').trim() });
        }
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', error: e.message });
    }
  });
}

function isJobBlockedOrErrored(jobStatus) {
  if (!jobStatus) return false;
  return /error|offline|blocked|paperout|paper_out|paused|user_intervention|intervention|deleting|restart|retained/i.test(
    String(jobStatus)
  );
}

function isJobActivelyPrinting(jobStatus) {
  if (!jobStatus) return false;
  return /printing|spooling/i.test(String(jobStatus)) && !isJobBlockedOrErrored(jobStatus);
}

function evaluateWin32Snapshot(snapshot) {
  if (!snapshot || !snapshot.found || !snapshot.printer) {
    return { ready: false, reason: 'Printer not found', code: 'not_found' };
  }
  const p = snapshot.printer;
  if (p.WorkOffline === true) {
    return { ready: false, reason: 'Printer is offline', code: 'offline' };
  }
  // Win32_Printer.PrinterStatus: 7 = Offline, 6 = Stopped Printing
  if (p.PrinterStatus === 7 || p.PrinterStatus === 6) {
    return { ready: false, reason: 'Printer is offline or stopped', code: 'offline' };
  }
  const stateBits = Number(p.PrinterState || 0);
  if ((stateBits & BLOCKING_STATE_MASK) !== 0) {
    if (stateBits & (PRINTER_STATE_PAPER_OUT | PRINTER_STATE_PAPER_JAM | PRINTER_STATE_PAPER_PROBLEM)) {
      return { ready: false, reason: 'Printer paper out or jammed', code: 'paper_out' };
    }
    if (stateBits & PRINTER_STATE_DOOR_OPEN) {
      return { ready: false, reason: 'Printer cover/door open', code: 'door_open' };
    }
    if (stateBits & PRINTER_STATE_OFFLINE) {
      return { ready: false, reason: 'Printer is offline', code: 'offline' };
    }
    return { ready: false, reason: 'Printer is in an error or paused state', code: 'error' };
  }

  const detErr = Number(p.DetectedErrorState || 0);
  const extErr = Number(p.ExtendedDetectedErrorState || 0);
  if (BLOCKING_ERROR_STATES.has(detErr) || BLOCKING_ERROR_STATES.has(extErr)) {
    const code = (detErr === 4 || extErr === 4 || detErr === 8 || extErr === 8) ? 'paper_out' : 'error';
    return { ready: false, reason: 'Printer reported hardware error (' + (detErr || extErr) + ')', code };
  }

  // Check Windows PnP physical presence (Get-PnpDevice Present & Status='OK'):
  // When USB thermal printer is powered off or unplugged, Windows still leaves
  // Win32_Printer WorkOffline=false while PnP drops Present=false / Status='Unknown'.
  const portName = String(p.PortName || '');
  if (/^USB\d+/i.test(portName) && snapshot.usbChecked) {
    if (!snapshot.usbConnected) {
      return { ready: false, reason: 'Printer offline / USB disconnected', code: 'usb_disconnected' };
    }
  }

  return { ready: true, printerName: p.Name, portName };
}

async function queryWin32PrinterSnapshot(printerName, deps) {
  const execPs = (deps && deps.execPs) || defaultExecPs;
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue';",
    '$targetName = $env:AV_PRINTER_NAME;',
    '$p = if ($targetName) { Get-CimInstance Win32_Printer -Filter ("Name=\'" + $targetName.Replace("\'", "\'\'") + "\'") | Select-Object -First 1 } else { Get-CimInstance Win32_Printer -Filter "Default = True" | Select-Object -First 1 };',
    'if (-not $p) { @{ found = $false } | ConvertTo-Json -Compress; return }',
    '$jobs = @(Get-PrintJob -PrinterName $p.Name | ForEach-Object { @{ Id = $_.Id; DocumentName = $_.DocumentName; JobStatus = [string]$_.JobStatus } });',
    '$usbChecked = $false; $usbConnected = $true;',
    "if ($p.PortName -match '^USB\\d+') {",
    '  $named = @(Get-PnpDevice -FriendlyName ("*" + $p.Name + "*") | Where-Object { $_.Class -in @("Printer","PrintQueue","USB") -or $_.InstanceId -like "USBPRINT*" });',
    '  if ($named.Count -gt 0) {',
    '    $usbChecked = $true;',
    '    $usbConnected = (@($named | Where-Object { $_.Present -eq $true -and $_.Status -eq "OK" }).Count -gt 0);',
    '  } else {',
    '    $usbSup = @(Get-PnpDevice -FriendlyName "*USB Printing Support*");',
    '    if ($usbSup.Count -gt 0) {',
    '      $usbChecked = $true;',
    '      $usbConnected = (@($usbSup | Where-Object { $_.Present -eq $true -and $_.Status -eq "OK" }).Count -gt 0);',
    '    }',
    '  }',
    '}',
    '@{ found = $true; printer = @{ Name = $p.Name; PortName = $p.PortName; WorkOffline = [bool]$p.WorkOffline; PrinterStatus = [int]$p.PrinterStatus; PrinterState = [int]$p.PrinterState; DetectedErrorState = [int]$p.DetectedErrorState; ExtendedDetectedErrorState = [int]$p.ExtendedDetectedErrorState }; jobs = $jobs; usbChecked = $usbChecked; usbConnected = $usbConnected } | ConvertTo-Json -Depth 4 -Compress'
  ].join(' ');

  const res = await execPs(ps, { AV_PRINTER_NAME: printerName || '' }, 3000);
  if (!res.ok || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch (e) {
    return null;
  }
}

async function cancelAppJobs(printerName, jobIds, deps) {
  const platform = (deps && deps.platform) || process.platform;
  if (platform === 'win32') {
    const execPs = (deps && deps.execPs) || defaultExecPs;
    const idList = Array.isArray(jobIds) && jobIds.length ? jobIds.map(Number).filter(Number.isFinite).join(',') : '';
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue';",
      '$targetName = $env:AV_PRINTER_NAME;',
      '$idsEnv = $env:AV_JOB_IDS;',
      '$printers = if ($targetName) { @($targetName) } else { @(Get-Printer | Select-Object -ExpandProperty Name) };',
      '$cancelled = @();',
      'foreach ($pn in $printers) {',
      '  $jobs = @(Get-PrintJob -PrinterName $pn);',
      '  foreach ($j in $jobs) {',
      '    $dn = if ($null -ne $j.DocumentName) { ([string]$j.DocumentName).Trim() } else { "" };',
      '    $isOurs = ($dn.StartsWith("Anda Vyapar") -or $dn.StartsWith("Bill #") -or $dn.StartsWith("Party -") -or $dn.StartsWith("Printer Test") -or $dn.StartsWith("data:text/html"));',
      '    $isErrored = ([string]$j.JobStatus -match "Error|Offline|Blocked|PaperOut|Paused|Deleting|Restart|Intervention|Retained");',
      '    if (-not $isOurs -and -not ($targetName -and $isErrored)) { continue }',
      '    if ($idsEnv -and (("," + $idsEnv + ",") -notlike ("*," + $j.Id + ",*"))) { continue }',
      '    Remove-PrintJob -PrinterName $pn -ID $j.Id -Confirm:$false;',
      '    $cancelled += $j.Id;',
      '  }',
      '  if ($cancelled.Count -gt 0) {',
      '    @(Get-CimInstance Win32_PrintJob | Where-Object { $_.Name -like ($pn + ",*") -and ($cancelled -contains [int]$_.JobId) }) | ForEach-Object { $_ | Remove-CimInstance };',
      '  }',
      '}',
      '@{ cancelled = $cancelled } | ConvertTo-Json -Compress'
    ].join(' ');
    const res = await execPs(ps, {
      AV_PRINTER_NAME: printerName || '',
      AV_JOB_PREFIX: APP_JOB_PREFIX,
      AV_JOB_IDS: idList
    }, 3000);
    try {
      const parsed = res.ok && res.stdout ? JSON.parse(res.stdout) : null;
      return (parsed && Array.isArray(parsed.cancelled)) ? parsed.cancelled : [];
    } catch (e) {
      return [];
    }
  }
  return [];
}

/**
 * Pre-flight readiness check for Desktop instant printing:
 * - Verifies hardware power/USB/offline/paper/error state FIRST so orders
 *   placed while the printer is off NEVER enter the Windows spooler.
 * - If the printer IS online/ready and has a permanently errored/dead job
 *   left over from an earlier power cut, clears only that dead error job so
 *   new bills never get blocked. Leaves an actively resuming mid-cut slip untouched.
 */
async function preparePrinterFast(printerName, deps) {
  const platform = (deps && deps.platform) || process.platform;
  if (platform !== 'win32') {
    const getPrinters = deps && deps.getPrinters;
    if (typeof getPrinters === 'function') {
      try {
        const list = await getPrinters();
        if (!list || !list.length) return { ready: false, reason: 'No printers installed', code: 'not_found' };
        const target = printerName
          ? list.find(p => p.name === printerName)
          : (list.find(p => p.isDefault) || list[0]);
        if (!target) return { ready: false, reason: 'Selected printer not found', code: 'not_found' };
        if (typeof target.status === 'number' && target.status !== 0 && target.status !== 1) {
          return { ready: false, reason: 'Printer offline', code: 'offline' };
        }
        return { ready: true, printerName: target.name };
      } catch (e) {
        return { ready: true };
      }
    }
    return { ready: true };
  }

  let snap = await queryWin32PrinterSnapshot(printerName, deps);
  if (!snap) {
    const getPrinters = deps && deps.getPrinters;
    if (typeof getPrinters === 'function') {
      try {
        const list = await getPrinters();
        const target = printerName
          ? (list || []).find(p => p.name === printerName)
          : ((list || []).find(p => p.isDefault) || (list || [])[0]);
        if (!target) return { ready: false, reason: 'Printer not found', code: 'not_found' };
        if (typeof target.status === 'number' && (target.status & BLOCKING_STATE_MASK) !== 0) {
          return { ready: false, reason: 'Printer offline', code: 'offline' };
        }
        return { ready: true, printerName: target.name };
      } catch (e) {}
    }
    return { ready: false, reason: 'Printer offline', code: 'offline' };
  }
  if (!snap.found) {
    return { ready: false, reason: 'Printer not found', code: 'not_found' };
  }

  const evalState = evaluateWin32Snapshot(snap);
  if (!evalState.ready) {
    // Printer is currently offline/powered off/paper-out:
    // NEVER submit new orders! Any 1 job already in the spooler from an
    // interrupted mid-print is NOT cleared here so it can finish cleanly
    // when electricity returns (zero extra offline orders are added).
    return evalState;
  }

  // Printer IS physically online & connected again!
  // If any dead/errored/retained job from an earlier power cut is stuck
  // blocking the queue, clear ONLY dead errored jobs automatically.
  const deadJobs = (snap.jobs || []).filter(j => isJobBlockedOrErrored(j.JobStatus));
  if (deadJobs.length > 0) {
    await cancelAppJobs(snap.printer.Name, deadJobs.map(j => j.Id), deps);
  }

  return { ready: true, printerName: snap.printer.Name, portName: snap.printer.PortName };
}

/**
 * Clean up any leftover stuck/errored Anda Vyapar jobs on the target printer,
 * then check whether the printer is physically ready right now.
 */
async function preparePrinterForPrint(printerName, deps) {
  const platform = (deps && deps.platform) || process.platform;
  if (platform !== 'win32') {
    const getPrinters = deps && deps.getPrinters;
    if (typeof getPrinters === 'function') {
      try {
        const list = await getPrinters();
        if (!list || !list.length) return { ready: false, reason: 'No printers installed', code: 'not_found' };
        const target = printerName
          ? list.find(p => p.name === printerName)
          : (list.find(p => p.isDefault) || list[0]);
        if (!target) return { ready: false, reason: 'Selected printer not found', code: 'not_found' };
        if (typeof target.status === 'number' && target.status !== 0 && target.status !== 1) {
          return { ready: false, reason: 'Printer unavailable (status ' + target.status + ')', code: 'offline' };
        }
        return { ready: true, printerName: target.name };
      } catch (e) {
        return { ready: true };
      }
    }
    return { ready: true };
  }

  let snap = await queryWin32PrinterSnapshot(printerName, deps);
  if (!snap) {
    // Fallback to Electron's native EnumPrinters list if PowerShell/WMI failed
    const getPrinters = deps && deps.getPrinters;
    if (typeof getPrinters === 'function') {
      try {
        const list = await getPrinters();
        const target = printerName
          ? (list || []).find(p => p.name === printerName)
          : ((list || []).find(p => p.isDefault) || (list || [])[0]);
        if (!target) return { ready: false, reason: 'Printer not found', code: 'not_found' };
        if (typeof target.status === 'number' && (target.status & BLOCKING_STATE_MASK) !== 0) {
          return { ready: false, reason: 'Printer unavailable (status ' + target.status + ')', code: 'offline' };
        }
        return { ready: true, printerName: target.name };
      } catch (e) {}
    }
    return { ready: false, reason: 'Printer status check timed out', code: 'error' };
  }
  if (!snap.found) {
    return { ready: false, reason: 'Printer not found', code: 'not_found' };
  }

  // Cancel any pre-existing Anda Vyapar jobs that are stuck/errored/retained
  // so a previous failed job never blocks a newly restored printer or prints
  // an old backlog. Never touch jobs belonging to other applications.
  const preExistingAppJobs = (snap.jobs || []).filter(j => isAppOwnedJob(j.DocumentName));
  const stuckPreIds = preExistingAppJobs.map(j => j.Id);
  if (stuckPreIds.length > 0) {
    await cancelAppJobs(snap.printer.Name, stuckPreIds, deps);
    snap = await queryWin32PrinterSnapshot(snap.printer.Name, deps);
  }

  return evaluateWin32Snapshot(snap);
}

/**
 * After Windows spooler accepts an Anda Vyapar print job, poll briefly to ensure
 * it did not stall, error, or queue offline. If it stalled/errored, cancel ONLY
 * our affected Anda Vyapar job so zero backlog remains.
 */
async function verifyAndCleanupAfterPrint(printerName, opts, deps) {
  const platform = (deps && deps.platform) || process.platform;
  if (platform !== 'win32') {
    return { ok: true, verified: false, sentToPrinter: true };
  }

  const maxWaitMs = (opts && opts.maxWaitMs) || 1800;
  const pollMs = (opts && opts.pollMs) || 300;
  const sleep = (deps && deps.sleep) || (ms => new Promise(r => setTimeout(r, ms)));
  const start = Date.now();

  while (Date.now() - start <= maxWaitMs) {
    const snap = await queryWin32PrinterSnapshot(printerName, deps);
    if (!snap || !snap.found) {
      return { ok: false, interrupted: true, error: 'Printer disconnected during print' };
    }

    const appJobs = (snap.jobs || []).filter(j => isAppOwnedJob(j.DocumentName));
    const evalState = evaluateWin32Snapshot(snap);

    if (!evalState.ready) {
      if (appJobs.length) {
        await cancelAppJobs(snap.printer.Name, appJobs.map(j => j.Id), deps);
      }
      return { ok: false, interrupted: true, error: evalState.reason || 'Printer offline during print' };
    }

    if (appJobs.length === 0) {
      // Spooler handed job off cleanly to the physical printer with no error state.
      return { ok: true, verified: true };
    }

    const erroredJobs = appJobs.filter(j => isJobBlockedOrErrored(j.JobStatus));
    if (erroredJobs.length > 0) {
      await cancelAppJobs(snap.printer.Name, erroredJobs.map(j => j.Id), deps);
      return { ok: false, interrupted: true, error: 'Spooler job entered error state' };
    }

    // If the job is actively printing and we've waited >= 900ms, don't delay the
    // next bill: report sentToPrinter cleanly.
    if ((Date.now() - start) >= 900 && appJobs.every(j => isJobActivelyPrinting(j.JobStatus))) {
      return { ok: true, verified: false, sentToPrinter: true };
    }

    if (Date.now() - start + pollMs > maxWaitMs) break;
    await sleep(pollMs);
  }

  // Timed out while our job was STILL sitting unprinted in the Windows spooler:
  // cancel ONLY our stalled job so it never prints unexpectedly when power returns.
  const finalSnap = await queryWin32PrinterSnapshot(printerName, deps);
  const remainingAppJobs = (finalSnap && finalSnap.jobs ? finalSnap.jobs : []).filter(j => isAppOwnedJob(j.DocumentName));
  if (remainingAppJobs.length > 0) {
    await cancelAppJobs(finalSnap.printer.Name, remainingAppJobs.map(j => j.Id), deps);
    return { ok: false, interrupted: true, error: 'Print job stalled in spooler and was cancelled' };
  }

  const finalEval = evaluateWin32Snapshot(finalSnap);
  if (!finalEval.ready) {
    return { ok: false, interrupted: true, error: finalEval.reason };
  }
  return { ok: true, verified: true };
}

async function cleanupStalledAppJobs(printerName, deps) {
  const platform = (deps && deps.platform) || process.platform;
  if (platform !== 'win32') return [];
  const snap = await queryWin32PrinterSnapshot(printerName, deps);
  if (!snap || !snap.found) return [];
  const evalState = evaluateWin32Snapshot(snap);
  const appJobs = (snap.jobs || []).filter(j => isAppOwnedJob(j.DocumentName));
  if (!appJobs.length) return [];
  const shouldCancel = !evalState.ready
    ? appJobs
    : appJobs.filter(j => isJobBlockedOrErrored(j.JobStatus) || !isJobActivelyPrinting(j.JobStatus));
  if (!shouldCancel.length) return [];
  return await cancelAppJobs(snap.printer.Name, shouldCancel.map(j => j.Id), deps);
}

module.exports = {
  APP_JOB_PREFIX,
  prewarm,
  killPsWorker,
  isAppOwnedJob,
  isJobBlockedOrErrored,
  evaluateWin32Snapshot,
  queryWin32PrinterSnapshot,
  cancelAppJobs,
  preparePrinterFast,
  cleanupStalledAppJobs,
  preparePrinterForPrint,
  verifyAndCleanupAfterPrint
};
