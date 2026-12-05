'use strict';
/**
 * Full lifecycle test of the print agent on a real Windows machine:
 *   technician install -> printers -> automatic update -> daily operation -> failures
 *   -> broken update + rollback -> damaged install + repair -> reinstall -> (soak)
 *   -> uninstall -> fresh install that replaces an old print agent -> uninstall.
 *
 * It CHANGES THE MACHINE: installs and removes the agent, adds test printers, kills processes and
 * stops the Windows print spooler for a moment. Run it only on a throwaway Windows (GitHub Actions
 * windows-2022 / windows-2025) or a dedicated test PC, never on a customer PC.
 * Needs administrator rights, Node 22 and the repo's dependencies (bun install).
 *
 *   node test/windows-e2e.js --old=<released setup.exe> --new=<setup.exe under test> --broken=<setup.exe whose agent crashes>
 *
 *   --old     what customers run today (the latest release). Installed with build/install.ps1, the
 *             technician command; this file is only the fallback if that command fails.
 *   --new     the build under test. Must be a newer version than --old.
 *   --broken  a build newer than --new whose agent crashes at start (rollback test).
 *
 * Env: E2E_SOAK_MINUTES (0 = no soak), E2E_SPOOL_PRINTERS (20), E2E_NET_PRINTERS (30),
 *      E2E_REPORT (results JSON file), GITHUB_STEP_SUMMARY (markdown summary, set by Actions).
 * Exit code 0 = every check passed. INFO lines are measurements, not pass/fail.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fake = require('./fake-printer');

const fileArg = (k) => {
  const hit = process.argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? path.resolve(hit.slice(k.length + 3)) : '';
};
const OLD = fileArg('old');
const NEW = fileArg('new');
const BROKEN = fileArg('broken');
const SOAK_MIN = Number(process.env.E2E_SOAK_MINUTES || 0);
const N_SPOOL = Number(process.env.E2E_SPOOL_PRINTERS || 20);
const N_NET = Number(process.env.E2E_NET_PRINTERS || 30);

const PRODUCT = 'Softwari Print Agent';
const INSTALL_DIR = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', PRODUCT);
const DATA_DIR = path.join(process.env.ProgramData || 'C:\\ProgramData', 'SoftwariPrintAgent');
const EXE = path.join(INSTALL_DIR, 'SoftwariPrintAgent.exe');
const TASK = PRODUCT;
const UPDATER_TASK = `${PRODUCT} Updater`;
const UNINSTALL_KEY = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SoftwariPrintAgent';
const RUN_KEY = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
// Start menu + desktop. Up to 2.3.0 the shortcuts were web links (.url) that only opened the status
// page; since 2.3.1 they are .lnk shortcuts that also start a closed agent (SoftwariPrintAgent.exe --open).
const SHORTCUT_DIRS = [
  path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
];
const SHORTCUT_FILES = SHORTCUT_DIRS.flatMap((d) => [path.join(d, `${PRODUCT}.lnk`), path.join(d, `${PRODUCT}.url`)]);
const shortcutIn = (dir) => ['.lnk', '.url'].map((e) => path.join(dir, `${PRODUCT}${e}`)).find((f) => fs.existsSync(f)) || null;
const DESKTOP_LNK = path.join(SHORTCUT_DIRS[1], `${PRODUCT}.lnk`);
const AGENT = 'http://127.0.0.1:2182';
const CONTROL = 'http://127.0.0.1:2183';
const POS_ORIGIN = 'https://e2e.softwari.com';
const SPOOL_PORT0 = 19400;
const NET_PORT0 = 19500;
const MANIFEST_PORT = 19290;
const LOGO_PORT = 19291;
const SCRATCH = 'C:\\SpaE2E';
const PDF_FILE = path.join(SCRATCH, 'pdf-out.pdf');
const OLD_AGENT_DIR = path.join(SCRATCH, 'OldPrintService');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (i) => String(i).padStart(2, '0');
const spoolName = (i) => `E2E Kitchen ${pad(i)}`;
const netName = (i) => `E2E Net ${pad(i)}`;

/* ------------------------------------------------------------------ results */

const results = [];
let phase = 'setup';
function check(name, ok, detail) {
  const d = detail == null ? '' : String(detail).replace(/\s+/g, ' ').slice(0, 400);
  results.push({ phase, name, ok: Boolean(ok), detail: d });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${phase}] ${name}${d ? `  (${d})` : ''}`);
  return Boolean(ok);
}
function info(name, detail) {
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  results.push({ phase, name, info: true, detail: d.slice(0, 600) });
  console.log(`INFO  [${phase}] ${name}: ${d.slice(0, 600)}`);
}
async function runPhase(name, fn) {
  phase = name;
  console.log(`\n=== ${name} ===`);
  const t = Date.now();
  try {
    await fn();
  } catch (error) {
    check('finished without an unexpected error', false, error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : error);
  }
  info('duration', `${Math.round((Date.now() - t) / 1000)} s`);
}

/* ------------------------------------------------------------- utilities */

/**
 * Environment for Windows PowerShell 5.1 children. A runner step in PowerShell 7 leaves its own
 * module folders in PSModulePath; 5.1 then loads 7's modules and cmdlets such as Get-FileHash or
 * Get-Acl "are not recognized". A technician's Win+R PowerShell has the normal path.
 */
const PS_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));

let psSeq = 0;
/** Run a Windows PowerShell 5.1 script (from a file, so no quoting surprises). */
function ps(script, timeoutMs) {
  psSeq += 1;
  const file = path.join(WORK, `ps-${psSeq}.ps1`);
  fs.writeFileSync(file, `\uFEFF$ProgressPreference = 'SilentlyContinue'\r\n${script}`, 'utf8');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
    encoding: 'utf8',
    timeout: timeoutMs || 120000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: PS_ENV,
  });
  fs.rmSync(file, { force: true });
  return { code: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}
function psJson(script, timeoutMs) {
  const r = ps(script, timeoutMs);
  try {
    return r.out ? JSON.parse(r.out) : null;
  } catch (e) {
    console.log(`  (PowerShell output was not JSON: ${r.out.slice(0, 300)} ${r.err.slice(0, 300)})`);
    return null;
  }
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function call(method, url, body, headers, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
  try {
    const r = await fetch(url, {
      method,
      headers: Object.assign(body ? { 'Content-Type': 'application/json' } : {}, headers || {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      json = null;
    }
    return { status: r.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: '', error: error.message };
  } finally {
    clearTimeout(timer);
  }
}
async function me() {
  const r = await call('GET', `${AGENT}/me`, null, null, 3000);
  return r.status === 200 && r.json && /Softwari/i.test(r.json.agent || '') ? r.json : null;
}
const adminCall = (action, body, timeoutMs) => call('POST', `${AGENT}/api/${action}`, body || {}, { 'X-Agent-Admin': '1' }, timeoutMs || 60000);
async function agentStatus() {
  const r = await call('GET', `${AGENT}/api/status`, null, { 'X-Agent-Admin': '1' }, 15000);
  return r.status === 200 ? r.json : null;
}
async function supervisorInfo() {
  const r = await call('GET', `${CONTROL}/`, null, null, 3000);
  return r.status === 200 ? r.json : null;
}
async function waitFor(fn, timeoutMs, everyMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      /* not yet */
    }
    await sleep(everyMs || 500);
  }
  return null;
}
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
};
const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    return '';
  }
};
const updateState = () => readJson(path.join(INSTALL_DIR, 'update-state.json')) || {};
const currentFolder = () => readText(path.join(INSTALL_DIR, 'current.txt'));

/** Version inside a setup.exe (unpacks it to a scratch folder). */
function versionOfSetup(exe) {
  const dir = path.join(WORK, `ver-${crypto.randomBytes(4).toString('hex')}`);
  spawnSync(exe, [`--extract=${dir}`], { windowsHide: true, timeout: 180000 });
  const v = (readJson(path.join(dir, 'app', 'package.json')) || {}).version || '';
  fs.rmSync(dir, { recursive: true, force: true });
  return v;
}

function processes() {
  const list = psJson(
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,SessionId,Name,CommandLine,ExecutablePath,WorkingSetSize,HandleCount | ConvertTo-Json -Compress -Depth 2'
  );
  if (!list) return [];
  return Array.isArray(list) ? list : [list];
}
const roleOf = (p) => (/--role=(\w+)/.exec(p.CommandLine || '') || [null, 'supervisor'])[1];
const isAgentProc = (p) => /^SoftwariPrintAgent\.exe$/i.test(p.Name || '');
/** The supervisor and everything it started (agent, renderer, Edge, spool workers). */
function treeOf(list, rootPid) {
  if (!(Number(rootPid) > 4)) return []; // 0 = System Idle: its "tree" is every process
  const kids = new Map();
  for (const p of list) {
    if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []);
    kids.get(p.ParentProcessId).push(p);
  }
  const root = list.find((p) => p.ProcessId === rootPid);
  const out = root ? [root] : [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    const id = queue.shift();
    for (const c of kids.get(id) || []) {
      if (seen.has(c.ProcessId)) continue;
      seen.add(c.ProcessId);
      out.push(c);
      queue.push(c.ProcessId);
    }
  }
  return out;
}
async function treeStats() {
  const sup = await supervisorInfo();
  const pid = sup && sup.supervisor ? sup.supervisor.pid : 0;
  const tree = pid ? treeOf(processes(), pid) : [];
  const sum = (k) => tree.reduce((n, p) => n + (Number(p[k]) || 0), 0);
  return {
    pid,
    procs: tree.length,
    mb: Math.round(sum('WorkingSetSize') / 1048576),
    handles: sum('HandleCount'),
    edge: tree.filter((p) => /^(msedge|chrome)\.exe$/i.test(p.Name || '')).length,
    roles: tree.filter(isAgentProc).map(roleOf),
  };
}
function taskkill(pid, tree) {
  spawnSync('taskkill.exe', ['/F', ...(tree ? ['/T'] : []), '/PID', String(pid)], { windowsHide: true, timeout: 30000 });
}
function taskState(name) {
  const r = spawnSync('schtasks.exe', ['/Query', '/TN', name, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const cols = String(r.stdout || '').trim().split('","');
  return r.status === 0 && cols.length >= 3 ? cols[2].replace(/"/g, '') : 'missing';
}

/* ---------------------------------------------------------------- tickets */

const LOGO = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" rx="12" fill="#222"/><text x="100" y="52" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">LOGO</text></svg>'
).toString('base64')}`;
const ITEMS = [
  ['Chicken Shawarma', 'شاورما دجاج'],
  ['Mixed Grill', 'مشاوي مشكلة'],
  ['Fattoush', 'فتوش'],
  ['Hummus', 'حمص'],
  ['Kunafa', 'كنافة'],
  ['Arabic Coffee', 'قهوة عربية'],
];
let ticketSeq = 0;
function ticketHtml(title, logo) {
  ticketSeq += 1;
  const rows = [0, 1, 2, 3]
    .map((k) => ITEMS[(ticketSeq + k) % ITEMS.length])
    .map(([en, ar], k) => `<tr><td>${k + 1} x ${en}<div class="ar">${ar}</div></td><td class="r">${(9.5 + k * 3).toFixed(2)}</td></tr>`)
    .join('');
  return `<html><head><meta charset="utf-8"><style>
    body{margin:0}.t{font-family:Tahoma,sans-serif;padding:3px 5px;color:#000}
    .logo{max-width:64mm;max-height:30mm;display:block;margin:4px auto}
    h2{text-align:center;margin:4px 0;font-size:24px}.c{text-align:center}
    table{width:100%;font-size:14px;border-collapse:collapse}td{padding:2px 0;vertical-align:top}td.r{text-align:right}
    .ar{direction:rtl;text-align:right;font-size:15px}hr{border:0;border-top:2px dashed #000}
  </style></head><body><div class="t">
    <img class="logo" src="${logo || LOGO}"><h2>${title}</h2>
    <div class="c">Order #${ticketSeq} - طاولة ${1 + (ticketSeq % 30)}</div><hr>
    <table>${rows}</table><hr><div class="c">${new Date().toISOString()}</div>
  </div></body></html>`;
}
function printTicket(printer, opts) {
  const o = opts || {};
  return call(
    'POST',
    `${AGENT}/print`,
    { printer, inv_no: o.doc || `e2e-${ticketSeq + 1}`, data: o.data || ticketHtml(printer, o.logo), type: o.type || 'html' },
    { Origin: POS_ORIGIN },
    o.timeoutMs || 30000
  );
}
const accepted = (r) => r.status === 200 || r.status === 202;

/* ------------------------------------------------------- fake printers */

const jobsBy = new Map(); // printer name -> jobs received (across unplug/replug)
const fakes = new Map(); // printer name -> { port, fp }
function plug(name, port) {
  if (!jobsBy.has(name)) jobsBy.set(name, []);
  const fp = fake.start({ port, out: path.join(WORK, 'printed', String(port)), png: false, onJob: (j) => jobsBy.get(name).push(j) });
  fakes.set(name, { port, fp });
}
function unplug(name) {
  const f = fakes.get(name);
  if (f && f.fp) {
    f.fp.server.close();
    f.fp = null;
  }
}
function replug(name) {
  const f = fakes.get(name);
  if (f && !f.fp) plug(name, f.port);
}
const received = (name) => (jobsBy.get(name) || []).length;
const lastJob = (name) => (jobsBy.get(name) || []).slice(-1)[0] || null;

/* ------------------------------------------------- update server (test key) */

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const TEST_PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const www = new Map();
const updateServer = http.createServer((req, res) => {
  const body = www.get(path.basename(req.url.split('?')[0]));
  if (!body) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Length': body.length });
  res.end(body);
});
function publish(version, exe) {
  const bin = fs.readFileSync(exe);
  www.clear();
  www.set(`setup-${version}.exe`, bin);
  const manifest = {
    product: 'softwari-print-agent',
    version,
    platforms: {
      'windows-x64': { url: `http://127.0.0.1:${MANIFEST_PORT}/setup-${version}.exe`, size: bin.length, sha256: crypto.createHash('sha256').update(bin).digest('hex') },
    },
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  www.set('update.json', bytes);
  www.set('update.json.sig', Buffer.from(crypto.sign(null, bytes, privateKey).toString('base64')));
}
/** Point the real SYSTEM updater task at the local test server (same task, same account). */
function useTestUpdater() {
  // start /wait: the program file is a windowless (GUI) program, which cmd would not wait for, and
  // the task would end at once instead of running as long as the updater does.
  const args = `/d /c set "SPA_UPDATE_TEST_PUBKEY=${TEST_PUB}" && set "SPA_UPDATE_QUIET_MS=5000" && start "" /wait "${EXE}" --role=updater --manifest-url=http://127.0.0.1:${MANIFEST_PORT}/update.json`;
  const r = ps(
    `$ErrorActionPreference = 'Stop'\r\n$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ${q(args)} -WorkingDirectory ${q(INSTALL_DIR)}\r\nSet-ScheduledTask -TaskName ${q(UPDATER_TASK)} -Action $a | Out-Null\r\n'ok'`
  );
  return r.out === 'ok' ? '' : `${r.out} ${r.err}`.trim();
}
/**
 * Press "Check for updates" on the status page (falls back to starting the task directly) and wait
 * until the SYSTEM updater has finished. Also measures how long the agent stopped answering.
 */
async function runUpdater(label) {
  const err = useTestUpdater();
  if (err) check(`${label}: updater task pointed at the test server`, false, err);
  const t0 = Date.now();
  let r = await adminCall('check-updates');
  if (!(r.status === 200 && r.json && r.json.started)) {
    check(`${label}: "Check for updates" button starts the updater`, false, `${r.status} ${r.text.slice(0, 200)}`);
    spawnSync('schtasks.exe', ['/Run', '/TN', UPDATER_TASK], { windowsHide: true });
  }
  let down = 0;
  let longestDown = 0;
  let downSince = 0;
  let sawRunning = false;
  const end = Date.now() + 8 * 60 * 1000;
  let state = {};
  let lastProcCheck = 0;
  let running = true;
  while (Date.now() < end) {
    r = await call('GET', `${AGENT}/me`, null, null, 1500);
    if (r.status !== 200) {
      if (!downSince) downSince = Date.now();
    } else if (downSince) {
      down += Date.now() - downSince;
      longestDown = Math.max(longestDown, Date.now() - downSince);
      downSince = 0;
    }
    // The updater process itself (the task status is not reliable for this).
    if (Date.now() - lastProcCheck > 2000) {
      lastProcCheck = Date.now();
      running = processes().some((p) => isAgentProc(p) && roleOf(p) === 'updater') || taskState(UPDATER_TASK) === 'Running';
      sawRunning = sawRunning || running;
    }
    state = updateState();
    if (!running && (sawRunning || (state.lastCheckAt || 0) >= t0) && !state.pending && Date.now() - t0 > 5000) break;
    await sleep(500);
  }
  if (downSince) longestDown = Math.max(longestDown, Date.now() - downSince);
  return { state, seconds: Math.round((Date.now() - t0) / 1000), longestDownMs: longestDown, totalDownMs: down, sawRunning };
}

/* --------------------------------------------------------- machine setup */

function setupPrinters() {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '$svc = Get-Service Spooler',
    "if ($svc.StartType -eq 'Disabled') { Set-Service Spooler -StartupType Automatic }",
    "if ($svc.Status -ne 'Running') { Start-Service Spooler; Start-Sleep -Seconds 3 }",
    "$drv = 'Generic / Text Only'",
    'if (-not (Get-PrinterDriver -Name $drv -ErrorAction SilentlyContinue)) { Add-PrinterDriver -Name $drv }',
    `foreach ($i in 1..${N_SPOOL}) {`,
    "  $n = '{0:D2}' -f $i",
    "  $port = 'SPA_E2E_' + $n",
    `  if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name $port -PrinterHostAddress '127.0.0.1' -PortNumber (${SPOOL_PORT0} + $i) }`,
    "  $name = 'E2E Kitchen ' + $n",
    '  if (-not (Get-Printer -Name $name -ErrorAction SilentlyContinue)) { Add-Printer -Name $name -DriverName $drv -PortName $port }',
    '}',
    '$pdf = $false',
    "if (Get-PrinterDriver -Name 'Microsoft Print To PDF' -ErrorAction SilentlyContinue) {",
    `  New-Item -ItemType Directory -Force -Path ${q(SCRATCH)} | Out-Null`,
    `  if (-not (Get-PrinterPort -Name ${q(PDF_FILE)} -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name ${q(PDF_FILE)} }`,
    `  if (-not (Get-Printer -Name 'E2E PDF' -ErrorAction SilentlyContinue)) { Add-Printer -Name 'E2E PDF' -DriverName 'Microsoft Print To PDF' -PortName ${q(PDF_FILE)} }`,
    '  $pdf = $true',
    '}',
    "@{ printers = @(Get-Printer | Where-Object { $_.Name -like 'E2E *' }).Count; pdf = $pdf; spooler = (Get-Service Spooler).Status.ToString() } | ConvertTo-Json -Compress",
  ];
  return psJson(lines.join('\r\n'), 300000);
}
function removeTestPrinters() {
  ps(
    [
      "Get-Printer | Where-Object { $_.Name -like 'E2E *' } | ForEach-Object { Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue; Remove-Printer -Name $_.Name -ErrorAction SilentlyContinue }",
      "Get-PrinterPort | Where-Object { $_.Name -like 'SPA_E2E_*' -or $_.Name -eq " + q(PDF_FILE) + ' } | ForEach-Object { Remove-PrinterPort -Name $_.Name -ErrorAction SilentlyContinue }',
    ].join('\r\n'),
    180000
  );
}
function installFacts() {
  return (
    psJson(
      [
        `$t = Get-ScheduledTask -TaskName ${q(TASK)} -ErrorAction SilentlyContinue`,
        `$u = Get-ScheduledTask -TaskName ${q(UPDATER_TASK)} -ErrorAction SilentlyContinue`,
        `$k = Get-ItemProperty -Path ${q(UNINSTALL_KEY)} -ErrorAction SilentlyContinue`,
        `$run = Get-ItemProperty -Path ${q(RUN_KEY)} -ErrorAction SilentlyContinue`,
        '[ordered]@{',
        '  task = [bool]$t; taskExec = [string]($t.Actions | Select-Object -First 1).Execute; taskGroup = [string]$t.Principal.GroupId',
        '  taskTriggers = @($t.Triggers | ForEach-Object { $_.CimClass.CimClassName })',
        '  updater = [bool]$u; updaterUser = [string]$u.Principal.UserId; updaterArgs = [string]($u.Actions | Select-Object -First 1).Arguments',
        '  appsEntry = [bool]$k; displayVersion = [string]$k.DisplayVersion; quietUninstall = [string]$k.QuietUninstallString',
        '  runKey = [bool]($run -and $run.PSObject.Properties.Name -contains "SoftwariPrintAgent")',
        `  dataAcl = [string]((Get-Acl -LiteralPath ${q(DATA_DIR)} -ErrorAction SilentlyContinue).Access | Where-Object { $_.IdentityReference -like '*Users' } | ForEach-Object { $_.FileSystemRights } | Select-Object -First 1)`,
        '} | ConvertTo-Json -Compress -Depth 3',
      ].join('\r\n')
    ) || {}
  );
}
function silentInstall(exe) {
  const t = Date.now();
  const r = spawnSync(exe, ['/S'], { windowsHide: true, timeout: 300000, stdio: 'ignore' });
  return { code: r.status, seconds: Math.round((Date.now() - t) / 1000) };
}
function silentUninstall() {
  const facts = installFacts();
  const cmd = facts.quietUninstall || `"${EXE}" --uninstall /S`;
  const r = spawnSync('cmd.exe', ['/d', '/c', cmd], { windowsHide: true, timeout: 120000, stdio: 'ignore', windowsVerbatimArguments: true });
  return { code: r.status, cmd };
}
async function addNetworkPrinters() {
  let ok = 0;
  for (let i = 1; i <= N_NET; i += 1) {
    const r = await adminCall('network-printer', { action: 'add', name: netName(i), ip: '127.0.0.1', port: NET_PORT0 + i, paperMm: i % 7 === 0 ? 58 : 80 });
    if (r.status === 200) ok += 1;
  }
  await adminCall('refresh');
  return ok;
}

/* ================================================================ phases */

const v = { old: '', new: '', broken: '' };
const allSpool = () => Array.from({ length: N_SPOOL }, (_, i) => spoolName(i + 1));
const allNet = () => Array.from({ length: N_NET }, (_, i) => netName(i + 1));
let hasPdf = false;

async function phasePreflight() {
  check('running as administrator', spawnSync('net', ['session'], { windowsHide: true }).status === 0);
  for (const [k, file] of Object.entries({ old: OLD, new: NEW, broken: BROKEN })) {
    if (!file || !fs.existsSync(file)) throw new Error(`--${k}=<setup.exe> is required (got "${file}")`);
    v[k] = versionOfSetup(file);
  }
  info('versions', v);
  check('versions are in update order (old < new < broken)', cmp(v.old, v.new) < 0 && cmp(v.new, v.broken) < 0, `${v.old} < ${v.new} < ${v.broken}`);
  const machine = psJson(
    [
      '$os = Get-CimInstance Win32_OperatingSystem',
      '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1',
      "$edge = @('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe','C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1",
      '[ordered]@{ os = $os.Caption; build = $os.BuildNumber; ramGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1); cpu = $cpu.Name; cores = $cpu.NumberOfLogicalProcessors;',
      '  edge = $edge; edgeVersion = if ($edge) { (Get-Item $edge).VersionInfo.ProductVersion } else { $null };',
      '  session = (Get-Process -Id $PID).SessionId; explorer = @(Get-Process explorer -ErrorAction SilentlyContinue).Count; user = [Environment]::UserName;',
      '  ps = $PSVersionTable.PSVersion.ToString() } | ConvertTo-Json -Compress',
    ].join('\r\n')
  );
  info('machine', machine || {});
  check('Microsoft Edge is installed (the agent renders tickets with it)', machine && machine.edge, machine && machine.edgeVersion);
  info('desktop session', machine && machine.explorer ? `interactive (session ${machine.session}, ${machine.explorer} explorer)` : `NO interactive desktop (session ${machine && machine.session}) - logon-task behaviour differs from a real PC`);
  check('agent not installed before the test (clean machine)', !fs.existsSync(EXE) && !(await me()), fs.existsSync(EXE) ? EXE : '');
  const p = setupPrinters();
  hasPdf = Boolean(p && p.pdf);
  check(`${N_SPOOL} Windows printers created (Generic / Text Only driver -> TCP port -> simulated printer)`, p && p.printers >= N_SPOOL, JSON.stringify(p));
  info('Microsoft Print to PDF available (Windows-driver path test)', String(hasPdf));
  for (let i = 1; i <= N_SPOOL; i += 1) plug(spoolName(i), SPOOL_PORT0 + i);
  for (let i = 1; i <= N_NET; i += 1) plug(netName(i), NET_PORT0 + i);
  updateServer.listen(MANIFEST_PORT, '127.0.0.1');
}

function cmp(a, b) {
  const pa = String(a).split('-')[0].split('.').map(Number);
  const pb = String(b).split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  return 0;
}

async function phaseTechnicianInstall() {
  // Exactly the technician command, except that the script comes from this checkout.
  const script = path.join(__dirname, '..', 'build', 'install.ps1');
  const t = Date.now();
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `[Net.ServicePointManager]::SecurityProtocol=3072; Get-Content -Raw -LiteralPath ${q(script)} | iex`],
    { encoding: 'utf8', timeout: 600000, windowsHide: true, env: PS_ENV }
  );
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  console.log(out.split(/\r?\n/).map((l) => `  | ${l}`).join('\n'));
  const m = /Installed: Softwari Print Agent (\S+) is running \((\d+) printers found\)/.exec(out);
  check('install command ends with "Installed: Softwari Print Agent x is running"', m, `${Math.round((Date.now() - t) / 1000)} s`);
  check('install command installed the latest release', m && m[1] === v.old, m ? m[1] : 'no version line');
  if (!(await me())) {
    info('fallback', `install command did not leave a running agent; installing ${v.old} with /S so the remaining phases can run`);
    const s = silentInstall(OLD);
    check(`fallback silent install of ${v.old} (exit code 0)`, s.code === 0, `exit ${s.code}`);
  }
}

async function phaseInstalledLayout(expectVersion) {
  const m = await waitFor(me, 60000);
  check('agent answers on localhost:2182', m, m ? `${m.version}, ${m.printers} printers` : '');
  check(`running version is ${expectVersion}`, m && m.version === expectVersion, m && m.version);
  check('program file installed', fs.existsSync(EXE), EXE);
  const cur = currentFolder();
  check('current.txt names a complete version folder', /^app-/.test(cur) && fs.existsSync(path.join(INSTALL_DIR, cur, 'src', 'main.js')), cur);
  const f = installFacts();
  check('auto-start task exists and starts the program', f.task && f.taskExec.toLowerCase().includes('softwariprintagent.exe'), `${f.taskExec} (group ${f.taskGroup})`);
  check('updater task exists and runs as SYSTEM', f.updater && /system|S-1-5-18/i.test(f.updaterUser), `${f.updaterUser} ${f.updaterArgs}`);
  check('listed in Apps & features with an uninstall command', f.appsEntry && /--uninstall \/S/.test(f.quietUninstall), `${f.displayVersion} | ${f.quietUninstall}`);
  check('Start menu and desktop shortcuts exist', SHORTCUT_DIRS.every((d) => shortcutIn(d)), SHORTCUT_DIRS.map((d) => path.basename(shortcutIn(d) || '-')).join(', '));
  check('settings folder exists and Windows users may write to it', fs.existsSync(DATA_DIR) && /Modify|FullControl/.test(f.dataAcl || ''), f.dataAcl);
  const page = await call('GET', `${AGENT}/`, null, null, 10000);
  check('status page opens', page.status === 200 && page.text.includes(PRODUCT), page.status);
  const ready = await waitFor(async () => {
    const s = await agentStatus();
    return s && s.renderer && s.renderer.state === 'ready' ? s : null;
  }, 120000);
  check('ticket renderer (Edge) is ready', ready, ready ? (ready.renderer.readyInfo && ready.renderer.readyInfo.browser) || 'ready' : '');
  const tree = await treeStats();
  info('processes', { roles: tree.roles, edge: tree.edge, mb: tree.mb, session: (processes().find((p) => p.ProcessId === tree.pid) || {}).SessionId });
}

async function phasePrinters() {
  const added = await addNetworkPrinters();
  check(`${N_NET} network printers added from the status page`, added === N_NET, `${added}/${N_NET}`);
  const r = await call('GET', `${AGENT}/getPrinters`, null, { Origin: POS_ORIGIN }, 30000);
  const names = new Set(((r.json && r.json.data) || []).map((p) => p.name));
  const missing = allSpool().concat(allNet()).filter((n) => !names.has(n));
  check('POS printer list shows every Windows and network printer', r.status === 200 && missing.length === 0, missing.length ? `missing ${missing.slice(0, 5).join(', ')}` : `${names.size} printers`);
  const st = await agentStatus();
  const prof = (n) => ((st && st.printers) || []).find((p) => p.name === n);
  const k1 = prof(spoolName(1));
  check('Windows receipt printers print through the Windows spooler (escpos, no direct IP)', k1 && k1.profile.mode === 'escpos' && !k1.profile.ip, k1 && JSON.stringify({ mode: k1.profile.mode, ip: k1.profile.ip, port: k1.port }));
  if (hasPdf) {
    const pdf = prof('E2E PDF');
    check('office printers use the Windows driver', pdf && pdf.profile.mode === 'driver', pdf && pdf.profile.why);
  }
  const s = await adminCall('printer', { name: netName(1), patch: { darkness: 'dark', feedLines: 6 } });
  check('printer setting saved from the status page', s.status === 200);
  const a = await printTicket(spoolName(1));
  const b = await printTicket(netName(1));
  const got = await waitFor(() => received(spoolName(1)) >= 1 && received(netName(1)) >= 1, 60000);
  check(`${v.old}: tickets print on a Windows printer and a network printer`, accepted(a) && accepted(b) && got, `${a.status}/${b.status}`);
}

/**
 * Make the auto-start task look like one created by a 2.2.x installer (sign-in trigger only, no
 * every-minute TimeTrigger), whatever the old release under test registered. The new version must
 * upgrade it by itself after the automatic update (checked in phase 7).
 */
function simulateOldAutostartTask() {
  const r = psJson(
    [
      `$x = (schtasks.exe /Query /TN ${q(TASK)} /XML | Out-String)`,
      "$x = $x -replace '(?s)<!--.*?-->', '' -replace '(?s)\\s*<TimeTrigger>.*?</TimeTrigger>', '' -replace '\\s*\\[spa-autostart-\\d+\\]', ''",
      '$f = Join-Path $env:TEMP "spa-old-task.xml"',
      '[IO.File]::WriteAllText($f, $x.Trim(), [Text.Encoding]::Unicode)',
      `$o = schtasks.exe /Create /TN ${q(TASK)} /XML $f /F 2>&1 | Out-String`,
      '[ordered]@{ code = $LASTEXITCODE; out = $o.Trim() } | ConvertTo-Json -Compress',
    ].join('\r\n')
  );
  const f = installFacts();
  const old = f.task && !(f.taskTriggers || []).some((t) => /TimeTrigger/.test(t));
  check('auto-start task set back to the 2.2.x definition (sign-in trigger only)', old, `${JSON.stringify(f.taskTriggers)} ${r ? r.out : ''}`);
}

async function phaseUpdate() {
  simulateOldAutostartTask();
  publish(v.new, NEW);
  // Keep the POS printing during the update: one ticket every 1.5 s.
  let streaming = true;
  const stream = { sent: 0, accepted: 0, refused: 0, byPrinter: new Map() };
  const before = new Map(allNet().map((n) => [n, received(n)]));
  const streamer = (async () => {
    let i = 0;
    while (streaming) {
      const name = netName(1 + (i % N_NET));
      i += 1;
      stream.sent += 1;
      const r = await printTicket(name, { timeoutMs: 10000 });
      if (accepted(r)) {
        stream.accepted += 1;
        stream.byPrinter.set(name, (stream.byPrinter.get(name) || 0) + 1);
      } else stream.refused += 1;
      await sleep(1500);
    }
  })();
  const u = await runUpdater(`update ${v.old} -> ${v.new}`);
  await sleep(5000);
  streaming = false;
  await streamer;
  const m = await waitFor(async () => {
    const x = await me();
    return x && x.version === v.new ? x : null;
  }, 60000);
  check(`PC updated itself ${v.old} -> ${v.new} (signed, via the SYSTEM task)`, m, `${u.state.lastResult || u.state.lastError || 'no result'} in ${u.seconds} s`);
  check('updater task really ran', u.sawRunning || (u.state.lastCheckAt || 0) > 0);
  check('update state says updated', new RegExp(`updated .* -> ${v.new.replace(/\./g, '\\.')}`).test(u.state.lastResult || ''), u.state.lastResult);
  check('current.txt points to the new version', currentFolder().startsWith(`app-${v.new}`), currentFolder());
  info('agent unavailable during the switch', `longest ${Math.round(u.longestDownMs / 100) / 10} s, total ${Math.round(u.totalDownMs / 100) / 10} s`);
  check('agent unavailable for less than 20 s during the update', u.longestDownMs < 20000, `${Math.round(u.longestDownMs / 1000)} s`);
  await sleep(3000);
  let lost = 0;
  for (const [name, n] of stream.byPrinter) if (received(name) - before.get(name) < n) lost += n - (received(name) - before.get(name));
  info('POS tickets during the update', `${stream.sent} sent, ${stream.accepted} accepted, ${stream.refused} refused (agent restarting)`);
  check('no ticket accepted during the update was lost', lost === 0, `${lost} lost`);
  const st = await agentStatus();
  const nets = ((st && st.printers) || []).filter((p) => p.source === 'network').length;
  check('settings kept: network printers still configured after the update', nets === N_NET, `${nets}/${N_NET}`);
  const p1 = ((st && st.printers) || []).find((p) => p.name === netName(1));
  check('settings kept: printer settings survive the update', p1 && p1.profile.darkness === 'dark' && p1.profile.feedLines === 6, p1 && `${p1.profile.darkness}/${p1.profile.feedLines}`);
  const old = fs.readdirSync(INSTALL_DIR).filter((n) => n.startsWith(`app-${v.old}`));
  info('previous version folder after the update', old.length ? `still there: ${old.join(', ')} (removed when no longer in use)` : 'removed');
}

async function phaseDailyOperation() {
  // a) every printer at once
  const names = allSpool().concat(allNet());
  const base = new Map(names.map((n) => [n, received(n)]));
  const t0 = Date.now();
  const answers = await Promise.all(names.map((n) => printTicket(n, { timeoutMs: 60000 })));
  const all = await waitFor(() => names.every((n) => received(n) > base.get(n)), 120000);
  const bad = answers.map((r, i) => [names[i], r.status]).filter(([, s]) => s !== 200 && s !== 202);
  check(`one ticket to each of ${names.length} printers at the same moment: all printed`, all && bad.length === 0, `${Math.round((Date.now() - t0) / 100) / 10} s${bad.length ? `, errors ${JSON.stringify(bad.slice(0, 5))}` : ''}`);
  const viaSpooler = allSpool().map(lastJob).filter(Boolean);
  check(
    'tickets through the Windows spooler arrive intact (raster image, 576 dots, cut)',
    viaSpooler.length === N_SPOOL && viaSpooler.every((j) => j.bands > 0 && j.width === 576 && j.height > 150 && j.cuts >= 1),
    JSON.stringify(viaSpooler.slice(0, 1))
  );
  const n7 = lastJob(netName(7));
  check('58 mm printer gets a 384-dot image', n7 && n7.width === 384, n7 && n7.width);

  // b) Windows driver (GDI) path
  if (hasPdf) {
    fs.rmSync(PDF_FILE, { force: true });
    const r = await printTicket('E2E PDF', { timeoutMs: 60000 });
    const pdf = await waitFor(() => fs.existsSync(PDF_FILE) && fs.statSync(PDF_FILE).size > 1000 && readText(PDF_FILE).startsWith('%PDF'), 60000);
    check('Windows driver printer (Microsoft Print to PDF) prints the ticket', accepted(r) && pdf, `${r.status} ${r.text.slice(0, 120)}`);
  }

  // c) raw and text tickets
  const n3 = netName(3);
  let before = received(n3);
  const raw = Buffer.concat([Buffer.from([0x1b, 0x40]), Buffer.from('E2E raw ticket\n\n\n'), Buffer.from([0x1d, 0x56, 0x00])]).toString('base64');
  const r1 = await printTicket(n3, { type: 'raw', data: raw });
  const r2 = await printTicket(n3, { type: 'text', data: 'E2E text ticket\nسطر عربي\n' });
  const got = await waitFor(() => received(n3) >= before + 2, 30000);
  check('raw ESC/POS and plain-text tickets print', accepted(r1) && accepted(r2) && got, `${r1.status}/${r2.status}`);

  // d) cash drawer
  const n2 = netName(2);
  before = received(n2);
  const d1 = await call('POST', `${AGENT}/openDrawer`, { printer: n2, request_id: 'e2e-drawer-1', reason: 'sale', reference: 'INV-1' }, { Origin: 'http://localhost:3000' });
  const kicked = await waitFor(() => received(n2) > before && lastJob(n2).drawer >= 1, 20000);
  check('cash drawer opens from an allowed POS site', d1.status === 200 && kicked, d1.status);
  before = received(n2);
  const d2 = await call('POST', `${AGENT}/openDrawer`, { printer: n2, request_id: 'e2e-drawer-1' }, { Origin: 'http://localhost:3000' });
  await sleep(2500);
  check('the same drawer request twice opens the drawer once', d2.status === 200 && d2.json && d2.json.duplicate === true && received(n2) === before, JSON.stringify(d2.json));
  const d3 = await call('POST', `${AGENT}/openDrawer`, { printer: n2, request_id: 'e2e-drawer-2' }, { Origin: 'https://evil.example.com' });
  check('cash drawer refuses sites that are not allowed', d3.status === 403, d3.status);

  // e) rush hour: 60 orders in 20 s, each a receipt + 3 kitchen tickets
  const plan = [];
  for (let o = 0; o < 60; o += 1) {
    const at = Math.round((o * 20000) / 60);
    plan.push({ at, name: netName(1 + (o % 5)) });
    for (let k = 0; k < 3; k += 1) {
      const pick = (o * 7 + k * 13) % (N_SPOOL + N_NET - 5);
      plan.push({ at, name: pick < N_SPOOL ? spoolName(1 + pick) : netName(6 + pick - N_SPOOL) });
    }
  }
  const startCounts = new Map(names.map((n) => [n, received(n)]));
  const sentAt = new Map();
  const statuses = {};
  let peak = { mb: 0, procs: 0, handles: 0 };
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const s = await treeStats();
      if (s.mb > peak.mb) peak = s;
      await sleep(2000);
    }
  })();
  const r0 = Date.now();
  const pending = [];
  for (const job of plan) {
    const wait = r0 + job.at - Date.now();
    if (wait > 0) await sleep(wait);
    if (!sentAt.has(job.name)) sentAt.set(job.name, []);
    sentAt.get(job.name).push(Date.now());
    pending.push(printTicket(job.name, { timeoutMs: 60000 }).then((r) => (statuses[r.status] = (statuses[r.status] || 0) + 1)));
  }
  await Promise.all(pending);
  const done = await waitFor(() => [...sentAt].every(([n, list]) => received(n) - startCounts.get(n) >= list.length), 180000);
  sampling = false;
  await sampler;
  const lat = [];
  for (const [n, list] of sentAt) {
    const jobs = (jobsBy.get(n) || []).slice(startCounts.get(n));
    list.forEach((t, k) => jobs[k] && lat.push(jobs[k].at - t));
  }
  lat.sort((a, b) => a - b);
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
  info('rush', `${plan.length} tickets in 20 s, answers ${JSON.stringify(statuses)}, submit->paper p50 ${pct(50)} ms p90 ${pct(90)} ms max ${lat[lat.length - 1]} ms`);
  info('memory at rush peak (agent + renderer + Edge + spool workers)', `${peak.mb} MB, ${peak.procs} processes, ${peak.handles} handles`);
  check(`rush hour: all ${plan.length} tickets printed, none failed`, done && Object.keys(statuses).every((s) => s === '200' || s === '202'), JSON.stringify(statuses));
  check('rush hour: 90% of tickets on paper within 5 s', lat.length && pct(90) < 5000, `p90 ${pct(90)} ms`);

  // f) logo server that never answers
  const hanging = new Set();
  const logoServer = http.createServer((qq, s) => {
    hanging.add(s);
    s.on('close', () => hanging.delete(s));
  });
  logoServer.listen(LOGO_PORT, '127.0.0.1');
  const ten = allNet().slice(10, 20);
  const b10 = new Map(ten.map((n) => [n, received(n)]));
  const l0 = Date.now();
  const lr = await Promise.all(ten.map((n) => printTicket(n, { logo: `http://127.0.0.1:${LOGO_PORT}/logo.png?${n}`, timeoutMs: 90000 })));
  const logoOk = await waitFor(() => ten.every((n) => received(n) > b10.get(n)), 90000);
  check('dead logo server: tickets still print (without the logo)', logoOk && lr.every(accepted), `${Math.round((Date.now() - l0) / 1000)} s, ${lr.map((r) => r.status).join(',')}`);
  for (const s of hanging) s.destroy();
  logoServer.close();

  // g) unplugged network printer
  const n4 = netName(4);
  unplug(n4);
  const u0 = Date.now();
  const ur = await printTicket(n4, { timeoutMs: 60000 });
  const failMs = Date.now() - u0;
  check('unplugged network printer: the POS gets "offline" quickly', ur.status === 503 && failMs < 10000, `${ur.status} ${ur.json && ur.json.reason} after ${failMs} ms`);
  const other = await printTicket(netName(5));
  check('other printers keep printing while one is unplugged', accepted(other), other.status);
  replug(n4);
  const back = await waitFor(async () => accepted(await printTicket(n4, { timeoutMs: 20000 })), 90000, 5000);
  check('printer plugged back in: printing resumes without a restart', back);

  // h) unplugged printer behind the Windows spooler (Windows keeps the job and retries)
  const k3 = spoolName(3);
  unplug(k3);
  const kb = received(k3);
  const k0 = Date.now();
  const kr = await printTicket(k3, { timeoutMs: 60000 });
  info('unplugged Windows-spooler printer', `POS answer ${kr.status} ${kr.json && (kr.json.reason || kr.json.route || '')} after ${Date.now() - k0} ms (Windows queues the job)`);
  replug(k3);
  const late = await waitFor(() => received(k3) > kb, 120000, 2000);
  info('after plugging it back in', late ? `Windows delivered the queued ticket after ${Math.round((Date.now() - k0) / 1000)} s` : 'the queued ticket was not delivered within 2 min');
  ps(`Get-PrintJob -PrinterName ${q(k3)} -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue`);
}

async function phaseRecovery() {
  let list = processes();
  const agentProc = list.find((p) => isAgentProc(p) && roleOf(p) === 'agent');
  if (check('agent process found', agentProc)) {
    const t = Date.now();
    taskkill(agentProc.ProcessId, true);
    await sleep(1000);
    const back = await waitFor(me, 60000);
    check('agent killed: supervisor restarts it', back, `${Math.round((Date.now() - t) / 1000)} s`);
    const pr = await waitFor(async () => accepted(await printTicket(netName(8), { timeoutMs: 30000 })), 90000, 3000);
    check('prints again after the agent was killed', pr);
  }

  list = processes();
  const sup = await supervisorInfo();
  const edge = treeOf(list, sup ? sup.supervisor.pid : 0).filter((p) => /^(msedge|chrome)\.exe$/i.test(p.Name || ''));
  if (check('renderer browser (Edge) processes found', edge.length > 0, `${edge.length}`)) {
    for (const p of edge) taskkill(p.ProcessId, true);
    const n = netName(9);
    const b = received(n);
    const t = Date.now();
    const r = await printTicket(n, { timeoutMs: 90000 });
    const ok = accepted(r) || (await waitFor(async () => accepted(await printTicket(n, { timeoutMs: 30000 })), 60000, 3000));
    check('Edge killed: the next ticket still prints', ok && (await waitFor(() => received(n) > b, 60000)), `${r.status} after ${Math.round((Date.now() - t) / 1000)} s`);
  }

  await printTicket(spoolName(2));
  list = processes();
  const spools = list.filter((p) => isAgentProc(p) && roleOf(p) === 'spool');
  if (check('Windows printing workers found', spools.length > 0, `${spools.length}`)) {
    for (const p of spools) taskkill(p.ProcessId, true);
    const n = spoolName(2);
    const b = received(n);
    const r = await printTicket(n, { timeoutMs: 60000 });
    check('printing workers killed: Windows printers still print', (await waitFor(() => received(n) > b, 60000)) && accepted(r), r.status);
  }

  // Windows print spooler stops (driver crash, Windows update)
  const stop = ps("Stop-Service Spooler -Force; (Get-Service Spooler).Status.ToString()", 120000);
  check('Windows print spooler stopped', /Stopped/.test(stop.out), stop.out || stop.err);
  const s0 = Date.now();
  const sr = await printTicket(spoolName(4), { timeoutMs: 60000 });
  info('spooler stopped: Windows printer ticket', `${sr.status} ${sr.json && (sr.json.reason || '')} after ${Date.now() - s0} ms`);
  check('spooler stopped: the POS gets an answer (no hang)', sr.status !== 0 && Date.now() - s0 < 30000, `${sr.status} after ${Date.now() - s0} ms`);
  const nr = await printTicket(netName(10));
  check('spooler stopped: network printers keep printing', accepted(nr), nr.status);
  ps('Start-Service Spooler', 120000);
  const n = spoolName(4);
  const b = received(n);
  const back = await waitFor(async () => accepted(await printTicket(n, { timeoutMs: 30000 })) && (await waitFor(() => received(n) > b, 15000)), 120000, 5000);
  check('spooler started again: Windows printers print again without restarting the agent', back);
  ps(`Get-Printer | Where-Object { $_.Name -like 'E2E *' } | ForEach-Object { Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue }`);

  // Corrupt settings file
  const cfgFile = path.join(DATA_DIR, 'config.json');
  const saved = fs.readFileSync(cfgFile);
  fs.writeFileSync(cfgFile, '{ "port": 2182, "printers": { broken');
  await call('POST', `${CONTROL}/restart-agent`, null, null, 5000);
  await sleep(3000);
  const alive = await waitFor(me, 60000);
  check('corrupt settings file: agent still starts (with defaults)', alive);
  fs.writeFileSync(cfgFile, saved);
  await call('POST', `${CONTROL}/restart-agent`, null, null, 5000);
  await sleep(3000);
  await waitFor(me, 60000);
  await adminCall('refresh');
  const st = await agentStatus();
  check('settings restored after the test', st && st.printers.filter((p) => p.source === 'network').length === N_NET);

  // This PC was installed by the previous release, whose auto-start task only re-checks after the next
  // sign-in, and was then updated automatically. The new version must upgrade the task (and the old
  // web-link shortcuts) by itself: the agent asks the SYSTEM updater for a check after its first start.
  const upgraded = await waitFor(() => {
    const f = installFacts();
    return (f.taskTriggers || []).some((t) => /TimeTrigger/.test(t)) ? f : null;
  }, 6 * 60 * 1000, 10000);
  check('auto-updated PC: auto-start task upgraded to re-check every minute (no reinstall)', upgraded, upgraded ? JSON.stringify(upgraded.taskTriggers) : 'still the old task after 6 min');
  const oldLinks = SHORTCUT_DIRS.filter((d) => fs.existsSync(path.join(d, `${PRODUCT}.url`)));
  check('auto-updated PC: shortcuts replaced by ones that start the agent', fs.existsSync(DESKTOP_LNK) && oldLinks.length === 0, SHORTCUT_DIRS.map((d) => path.basename(shortcutIn(d) || '-')).join(', '));
  const waitReady = () =>
    waitFor(async () => {
      const x = await agentStatus();
      return x && x.renderer && x.renderer.state === 'ready';
    }, 120000);

  // "End task" in Task Manager / antivirus / crash takes the supervisor down with the agent.
  // Windows must start it again by itself within about a minute.
  const s = await supervisorInfo();
  if (check('supervisor found', s && s.supervisor && s.supervisor.pid)) {
    const t = Date.now();
    taskkill(s.supervisor.pid, true);
    await sleep(2000);
    info('agent fully closed (supervisor + agent + renderer)', (await me()) ? 'already back (the every-minute check fired)' : 'yes');
    const healed = await waitFor(me, 120000, 2000);
    check('closed in Task Manager: back by itself within 2 minutes', healed, healed ? `after ${Math.round((Date.now() - t) / 1000)} s` : 'not within 120 s');
    if (!healed) {
      spawnSync('schtasks.exe', ['/Run', '/TN', TASK], { windowsHide: true });
      check('the auto-start task starts the agent (what happens at sign-in / boot)', await waitFor(me, 90000));
    }
    await waitReady();
  }

  // Closed agent + double-click on the desktop shortcut: it must start the agent (it used to only open
  // a web page that could not load). The every-minute task is paused so only the shortcut can do it.
  const s2 = await supervisorInfo();
  if (fs.existsSync(DESKTOP_LNK) && s2 && s2.supervisor && s2.supervisor.pid) {
    spawnSync('schtasks.exe', ['/Change', '/TN', TASK, '/DISABLE'], { windowsHide: true });
    taskkill(s2.supervisor.pid, true);
    await sleep(2000);
    const closed = !(await me());
    const t = Date.now();
    spawn('explorer.exe', [DESKTOP_LNK], { detached: true, stdio: 'ignore' }).unref();
    const back = await waitFor(me, 45000, 1000);
    spawnSync('schtasks.exe', ['/Change', '/TN', TASK, '/ENABLE'], { windowsHide: true });
    check('desktop shortcut starts a closed agent', closed && back, back ? `answering ${Math.round((Date.now() - t) / 1000)} s after the double-click` : closed ? 'not within 45 s' : 'agent was not closed');
    if (!back) {
      spawnSync('schtasks.exe', ['/Run', '/TN', TASK], { windowsHide: true });
      await waitFor(me, 90000);
    }
    await waitReady();
  }
}

async function phaseBrokenUpdate() {
  publish(v.broken, BROKEN);
  const u = await runUpdater(`broken update ${v.broken}`);
  const m = await waitFor(async () => {
    const x = await me();
    return x && x.version === v.new ? x : null;
  }, 120000);
  check(`broken ${v.broken} rolled back automatically to ${v.new}`, m && /failed/.test(u.state.lastResult || '') && /restored/.test(u.state.lastResult || ''), `${u.state.lastResult || u.state.lastError} (${u.seconds} s)`);
  check('current.txt points to the working version again', currentFolder().startsWith(`app-${v.new}`), currentFolder());
  const n = netName(11);
  const b = received(n);
  const r = await printTicket(n, { timeoutMs: 60000 });
  check('prints normally after the rollback', accepted(r) && (await waitFor(() => received(n) > b, 30000)), r.status);
  const leftovers = fs.readdirSync(INSTALL_DIR).filter((x) => x.startsWith(`app-${v.broken}`));
  check('the failed version is removed from the PC', leftovers.length === 0, leftovers.join(', ') || 'removed');
  const again = await runUpdater('broken update offered again');
  check('the failed version is skipped from then on', /skipped/.test(again.state.lastResult || ''), again.state.lastResult);
  check('still running the working version', (await me() || {}).version === v.new);
  const f = installFacts();
  check('Apps & features shows the running version', f.displayVersion === v.new, `shows ${f.displayVersion}, running ${v.new}`);
}

async function phaseRepair() {
  const cur = currentFolder();
  const dmg = path.join(INSTALL_DIR, cur, 'node_modules', 'pngjs');
  fs.rmSync(dmg, { recursive: true, force: true });
  check('install damaged on purpose (a library deleted, like an antivirus would)', !fs.existsSync(dmg), dmg);
  const others = fs.readdirSync(INSTALL_DIR).filter((n) => /^app-/.test(n) && n !== cur);
  await call('POST', `${CONTROL}/restart-agent`, null, null, 5000);
  await sleep(4000);
  const alive = await waitFor(me, 60000);
  // With a complete older copy next to it (the previous version is kept until the next update),
  // the agent starts from that copy; otherwise from the damaged one and reports the damage.
  check('damaged install: the agent still starts and answers', alive, alive ? `running ${alive.version}; other copies: ${others.join(', ') || 'none'}` : '');
  const st = await agentStatus();
  if (alive && alive.version === v.new) {
    check('damaged install is reported on the status page', st && st.install && st.install.missing && st.install.missing.length > 0, st && JSON.stringify(st.install));
  } else {
    info('damaged install', `started from the complete copy ${st && st.install ? st.install.dir : '?'} instead`);
  }
  const pr = await printTicket(netName(14), { timeoutMs: 60000 });
  check('damaged install: tickets still print', accepted(pr), pr.status);
  publish(v.new, NEW);
  const u = await runUpdater('repair');
  const m = await waitFor(async () => {
    const x = await me();
    return x && x.version === v.new ? x : null;
  }, 120000);
  const st2 = await waitFor(async () => {
    const x = await agentStatus();
    return x && x.install && x.install.missing.length === 0 && x.renderer.state === 'ready' ? x : null;
  }, 120000);
  check('updater repaired the install with a fresh copy of the same version', m && st2 && currentFolder() !== cur, `${u.state.lastResult || u.state.lastError}; ${cur} -> ${currentFolder()}`);
  const n = netName(12);
  const b = received(n);
  const r = await printTicket(n, { timeoutMs: 60000 });
  check('prints normally after the repair', accepted(r) && (await waitFor(() => received(n) > b, 30000)), r.status);
}

async function phaseReinstall() {
  const s = silentInstall(NEW);
  check(`reinstall ${v.new} over the running agent (silent, exit code 0)`, s.code === 0, `exit ${s.code} after ${s.seconds} s`);
  const m = await waitFor(me, 60000);
  check('agent answers after the reinstall', m && m.version === v.new, m && m.version);
  const st = await agentStatus();
  const nets = st ? st.printers.filter((p) => p.source === 'network').length : 0;
  const p1 = st ? st.printers.find((p) => p.name === netName(1)) : null;
  check('reinstall keeps network printers and printer settings', nets === N_NET && p1 && p1.profile.darkness === 'dark', `${nets} network, darkness ${p1 && p1.profile.darkness}`);
  const f = installFacts();
  check('reinstall restores the normal updater task', String(f.updaterArgs || '').trim() === '--role=updater', f.updaterArgs);
  check('auto-start task re-checks every minute even before the next sign-in', (f.taskTriggers || []).some((t) => /TimeTrigger/.test(t)), JSON.stringify(f.taskTriggers));
  check('reinstall: shortcuts start the agent (no web links left)', fs.existsSync(DESKTOP_LNK) && SHORTCUT_DIRS.every((d) => !fs.existsSync(path.join(d, `${PRODUCT}.url`))), SHORTCUT_DIRS.map((d) => path.basename(shortcutIn(d) || '-')).join(', '));
  const r = await printTicket(spoolName(5));
  check('prints after the reinstall', accepted(r), r.status);

  // Self-healing with this version's task: the supervisor dies (antivirus, crash) between installing
  // and the next sign-in. Windows must start it again within ~1 minute.
  const sv = await supervisorInfo();
  if (check('supervisor found', sv && sv.supervisor && sv.supervisor.pid)) {
    const t = Date.now();
    taskkill(sv.supervisor.pid, true);
    await sleep(2000);
    const healed = await waitFor(me, 150000, 2000);
    check('supervisor killed: Windows starts the agent again by itself', healed, healed ? `after ${Math.round((Date.now() - t) / 1000)} s` : 'not within 150 s');
    if (!healed) spawnSync('schtasks.exe', ['/Run', '/TN', TASK], { windowsHide: true });
    await waitFor(async () => {
      const x = await agentStatus();
      return x && x.renderer && x.renderer.state === 'ready';
    }, 120000);
  }
}

async function phaseSoak() {
  if (!SOAK_MIN) {
    info('soak', 'skipped (set E2E_SOAK_MINUTES)');
    return;
  }
  const names = allSpool().concat(allNet());
  const start = new Map(names.map((n) => [n, received(n)]));
  const sent = new Map();
  const statuses = {};
  const samples = [];
  const end = Date.now() + SOAK_MIN * 60000;
  const spoolUntil = Date.now() + Math.min(5, SOAK_MIN) * 60000;
  let nextSample = 0;
  let i = 0;
  while (Date.now() < end) {
    // one order every 4 s: receipt + 3 kitchen tickets. Windows printers only in the first 5 minutes,
    // so their idle workers can be seen stopping on long runs.
    const useSpool = Date.now() < spoolUntil;
    const order = [netName(1 + (i % 5))];
    for (let k = 0; k < 3; k += 1) order.push(useSpool && k === 0 ? spoolName(1 + ((i + k) % N_SPOOL)) : netName(6 + ((i * 3 + k) % (N_NET - 5))));
    i += 1;
    for (const n of order) {
      sent.set(n, (sent.get(n) || 0) + 1);
      printTicket(n, { timeoutMs: 60000 }).then((r) => (statuses[r.status] = (statuses[r.status] || 0) + 1));
    }
    if (Date.now() >= nextSample) {
      const s = await treeStats();
      samples.push(Object.assign({ min: Math.round((Date.now() - (end - SOAK_MIN * 60000)) / 60000) }, s));
      nextSample = Date.now() + 60000;
    }
    await sleep(4000);
  }
  await sleep(15000);
  const lost = [...sent].reduce((n, [name, k]) => n + Math.max(0, k - (received(name) - start.get(name))), 0);
  const total = [...sent.values()].reduce((a, b) => a + b, 0);
  info('soak', `${SOAK_MIN} min, ${total} tickets, answers ${JSON.stringify(statuses)}`);
  info('soak memory per minute (MB)', samples.map((s) => s.mb).join(' '));
  info('soak processes per minute', samples.map((s) => s.procs).join(' '));
  check(`soak: all ${total} tickets printed`, lost === 0 && Object.keys(statuses).every((s) => s === '200' || s === '202'), `${lost} lost`);
  const k = Math.max(1, Math.floor(samples.length / 5));
  const avg = (arr) => arr.reduce((a, s) => a + s.mb, 0) / arr.length;
  const head = avg(samples.slice(1, 1 + k));
  const tail = avg(samples.slice(-k));
  check('soak: memory does not keep growing (last fifth < first fifth + 40%)', tail < head * 1.4 + 50, `${Math.round(head)} MB -> ${Math.round(tail)} MB`);
  const handlesHead = samples[1] ? samples[1].handles : 0;
  const handlesTail = samples[samples.length - 1].handles;
  check('soak: handles do not keep growing', handlesTail < handlesHead * 1.5 + 500, `${handlesHead} -> ${handlesTail}`);
  if (SOAK_MIN >= 40) {
    const last = samples[samples.length - 1];
    const workers = last.roles.filter((r) => r === 'spool').length;
    check('idle Windows printing workers stop after 30 minutes', workers <= 1, `${workers} spool processes (1 = printer discovery)`);
  }
}

const isAgentEdge = (p) => /^(msedge|chrome)\.exe$/i.test(p.Name || '') && /softwari-renderer-/i.test(p.CommandLine || '');

async function phaseUninstall() {
  const sup = await supervisorInfo();
  const rootPid = sup && sup.supervisor ? Number(sup.supervisor.pid) || 0 : 0;
  const treePids = rootPid > 4 ? treeOf(processes(), rootPid).filter((p) => isAgentProc(p) || /^(msedge|chrome)\.exe$/i.test(p.Name || '')).map((p) => p.ProcessId) : [];
  info('agent processes before uninstall', `${treePids.length}`);
  const u = silentUninstall();
  check('silent uninstall from the Apps & features command', u.code === 0, `exit ${u.code}: ${u.cmd}`);
  const gone = await waitFor(() => !fs.existsSync(INSTALL_DIR), 60000, 1000);
  check('program folder removed', gone, gone ? '' : fs.existsSync(INSTALL_DIR) ? fs.readdirSync(INSTALL_DIR).join(', ') : '');
  const f = installFacts();
  check('auto-start and updater tasks removed', !f.task && !f.updater);
  check('removed from Apps & features', !f.appsEntry);
  check('no Run-key fallback left behind', !f.runKey);
  check('shortcuts removed', SHORTCUT_FILES.every((f) => !fs.existsSync(f)), SHORTCUT_FILES.filter((f) => fs.existsSync(f)).join(', '));
  const list = processes();
  const left = list.filter((p) => isAgentProc(p) || isAgentEdge(p) || (treePids.includes(p.ProcessId) && /^(msedge|chrome)\.exe$/i.test(p.Name || '')));
  check('no agent, renderer or Edge process left running', left.length === 0, left.map((p) => `${p.Name}:${p.ProcessId}`).join(', '));
  check('port 2182 is free', !(await me()) && (await call('GET', `${AGENT}/me`, null, null, 2000)).status === 0);
  check('settings and logs kept in ProgramData (as documented)', fs.existsSync(path.join(DATA_DIR, 'config.json')));
}

async function phaseReplaceOldAgent() {
  // A previous print agent (another vendor's program) owns port 2182 and starts with Windows.
  fs.mkdirSync(OLD_AGENT_DIR, { recursive: true });
  const oldExe = path.join(OLD_AGENT_DIR, 'OldPrintService.exe');
  fs.copyFileSync(process.execPath, oldExe);
  fs.writeFileSync(
    path.join(OLD_AGENT_DIR, 'old.js'),
    "require('node:http').createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(JSON.stringify({ status: 'success', agent: 'Old Print Service' })); }).listen(2182, '127.0.0.1');\n"
  );
  const child = spawn(oldExe, [path.join(OLD_AGENT_DIR, 'old.js')], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  ps(`Set-ItemProperty -Path ${q(RUN_KEY)} -Name 'OldPrintService' -Value ${q(`"${oldExe}" "${path.join(OLD_AGENT_DIR, 'old.js')}"`)}`);
  const up = await waitFor(async () => {
    const r = await call('GET', `${AGENT}/me`, null, null, 2000);
    return r.json && r.json.agent === 'Old Print Service';
  }, 20000);
  check('old print agent running on port 2182 with a Windows autostart entry', up);
  const s = silentInstall(NEW);
  check(`fresh install of ${v.new} (silent, exit code 0)`, s.code === 0, `exit ${s.code} after ${s.seconds} s`);
  const m = await waitFor(me, 60000);
  check('new agent owns port 2182', m && m.version === v.new, m ? m.version : 'no Softwari agent answering');
  const stillThere = processes().filter((p) => (p.ExecutablePath || '').toLowerCase() === oldExe.toLowerCase());
  check('old agent stopped', stillThere.length === 0);
  const run = psJson(`$p = Get-ItemProperty -Path ${q(RUN_KEY)} -ErrorAction SilentlyContinue; @{ old = [bool]($p -and $p.PSObject.Properties.Name -contains 'OldPrintService') } | ConvertTo-Json -Compress`);
  check("old agent's autostart entry removed", run && !run.old);
  const backup = fs.readdirSync(DATA_DIR).filter((x) => /^old-agent-backup-.*\.json$/.test(x));
  check('removed autostart entry backed up in ProgramData', backup.length > 0, backup.join(', '));
  const st = await agentStatus();
  info('settings after uninstall + fresh install', `${st ? st.printers.filter((p) => p.source === 'network').length : 0} network printers kept from before`);
  const r = await printTicket(netName(13));
  check('prints after the fresh install', accepted(r), r.status);
}

/* ------------------------------------------------------------------ main */

function writeReport() {
  const checks = results.filter((r) => !r.info);
  const failed = checks.filter((r) => !r.ok);
  if (process.env.E2E_REPORT) fs.writeFileSync(process.env.E2E_REPORT, JSON.stringify({ versions: v, results }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [`## Windows lifecycle test: ${failed.length ? `${failed.length} FAILED` : 'all passed'} (${checks.length - failed.length}/${checks.length})`, ''];
    md.push(`Versions: old ${v.old}, new ${v.new}, broken ${v.broken}`, '');
    md.push('| Phase | Check | Result | Detail |', '|---|---|---|---|');
    for (const r of results) {
      const res = r.info ? 'info' : r.ok ? 'pass' : '**FAIL**';
      md.push(`| ${r.phase} | ${r.name.replace(/\|/g, '/')} | ${res} | ${String(r.detail || '').replace(/\|/g, '/').slice(0, 200)} |`);
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`);
  }
  console.log(`\n[windows-e2e] ${checks.length - failed.length}/${checks.length} checks passed`);
  for (const f of failed) console.log(`  FAILED [${f.phase}] ${f.name}  ${f.detail}`);
  return failed.length;
}

async function cleanup() {
  phase = 'cleanup';
  try {
    if (fs.existsSync(EXE)) silentUninstall();
    spawnSync('taskkill.exe', ['/F', '/T', '/IM', 'OldPrintService.exe'], { windowsHide: true });
    ps(`Remove-ItemProperty -Path ${q(RUN_KEY)} -Name 'OldPrintService' -ErrorAction SilentlyContinue`);
    removeTestPrinters();
    await sleep(3000);
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch (e) {
    console.log(`cleanup: ${e.message}`);
  }
  for (const f of fakes.values()) if (f.fp) f.fp.server.close();
  updateServer.close();
}

async function main() {
  let fatal = false;
  await runPhase('1 preflight', async () => {
    try {
      await phasePreflight();
    } catch (e) {
      fatal = true;
      throw e;
    }
  });
  if (!fatal) {
    await runPhase('2 technician install', phaseTechnicianInstall);
    await runPhase('3 installed layout', () => phaseInstalledLayout(v.old));
    await runPhase('4 printers', phasePrinters);
    await runPhase('5 automatic update', phaseUpdate);
    await runPhase('6 daily operation', phaseDailyOperation);
    await runPhase('7 failures and recovery', phaseRecovery);
    await runPhase('8 broken update', phaseBrokenUpdate);
    await runPhase('9 damaged install', phaseRepair);
    await runPhase('10 reinstall', phaseReinstall);
    await runPhase('11 soak', phaseSoak);
    await runPhase('12 uninstall', phaseUninstall);
    await runPhase('13 replace an old agent', phaseReplaceOldAgent);
  }
  // Logs for the report before cleanup removes the install (ProgramData is kept by the uninstaller).
  try {
    fs.cpSync(path.join(DATA_DIR, 'logs'), path.join(process.env.E2E_LOGS || path.join(WORK, 'agent-logs')), { recursive: true });
  } catch (e) {
    /* no logs */
  }
  await cleanup();
  const failed = writeReport();
  process.exit(failed || fatal ? 1 : 0);
}

main().catch(async (error) => {
  console.error('WINDOWS E2E ERROR', error);
  await cleanup();
  writeReport();
  process.exit(1);
});
