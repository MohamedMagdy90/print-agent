'use strict';
/**
 * The agent: HTTP API + per-printer queues. It never runs native printing code itself (that lives
 * in worker processes), so it stays responsive whatever a printer does. Heartbeat to the
 * supervisor every 2 s; if it ever stops, the supervisor restarts it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { IS_WIN, VERSION, PRODUCT, DATA_DIR, APP_DIR, isSea } = require('./env');
const appdirs = require('./appdirs');
const { createLogger } = require('./log');
const config = require('./config');
const { PrinterRegistry } = require('./printers');
const { LaneManager } = require('./lanes');
const { Renderer, Executor } = require('./printJob');
const { HealthMonitor } = require('./health');
const { DirectPrintClient } = require('./directPrint');
const { createHttpServer, statusFor, HttpError, originMatches } = require('./http');

const EXIT_RESTART = 75;
const UPDATER_TASK = 'Softwari Print Agent Updater';

/** Libraries missing from this installed copy ([] = healthy; development runs are not checked). */
const INSTALL_MISSING = isSea() ? appdirs.missingFiles(APP_DIR) : [];

/**
 * A damaged copy cannot print. Ask the SYSTEM updater to reinstall a complete copy into a fresh
 * folder (it does that even for the same version). At most once per 10 minutes.
 */
function requestRepair(log) {
  const marker = path.join(DATA_DIR, 'repair-requested.txt');
  try {
    const last = Number(fs.readFileSync(marker, 'utf8')) || 0;
    if (Date.now() - last < 10 * 60 * 1000) return log.warn('repair already requested a few minutes ago; waiting for it');
  } catch (e) {
    /* first request */
  }
  try {
    fs.writeFileSync(marker, String(Date.now()));
  } catch (e) {
    /* best effort */
  }
  if (!IS_WIN) return;
  const r = spawnSync('schtasks.exe', ['/Run', '/TN', UPDATER_TASK], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (r.status === 0) log.warn('automatic repair started: a complete copy is downloaded and installed (1-3 minutes)');
  else log.error('could not start the automatic repair. Download and run the installer again: https://github.com/MohamedMagdy90/print-agent/releases/latest/download/SoftwariPrintAgentSetup.zip');
}

/**
 * A new version (automatic update or install) asks the SYSTEM updater to run once soon, so this
 * version's setup work happens now instead of within 6 hours - e.g. PCs installed by 2.2.x get the
 * auto-start task that re-checks every minute (an agent closed in Task Manager stayed down until the
 * next sign-in). Done when the updater has recorded this version (update-state.json
 * housekeepingVersion); asked again after an agent restart and up to 6 times per run, at most every
 * 2 minutes. Not stored as done before the updater really ran (a restart right after an update lost
 * the request in 2.3.1 testing).
 */
function requestHousekeeping(log) {
  if (!IS_WIN || !isSea() || VERSION.includes('-')) return;
  const stateFile = path.join(path.dirname(process.execPath), 'update-state.json');
  const marker = path.join(DATA_DIR, 'housekeeping-requested.txt');
  const done = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).housekeepingVersion === VERSION;
    } catch (e) {
      return false;
    }
  };
  let tries = 0;
  const attempt = () => {
    if (done()) return;
    let last = 0;
    try {
      last = Number(fs.readFileSync(marker, 'utf8')) || 0;
    } catch (e) {
      /* never asked */
    }
    if (Date.now() - last >= 2 * 60 * 1000) {
      try {
        fs.writeFileSync(marker, String(Date.now()));
      } catch (e) {
        /* best effort */
      }
      const r = spawnSync('schtasks.exe', ['/Run', '/TN', UPDATER_TASK], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
      log.info(`${VERSION}: asked the updater to finish setting up this version (${r.status === 0 ? 'started' : 'could not start it'})`);
    }
    tries += 1;
    if (tries < 6) setTimeout(attempt, 3 * 60 * 1000).unref();
  };
  setTimeout(attempt, 30 * 1000).unref();
}

/** What the SYSTEM updater last did (written next to the program, readable by everyone). */
function updateStatus() {
  if (VERSION.includes('-')) return { enabled: false, installed: isSea(), channel: 'manual' };
  const enabled = !(config.get().updates && config.get().updates.enabled === false);
  if (!isSea()) return { enabled, installed: false };
  try {
    const st = JSON.parse(fs.readFileSync(path.join(path.dirname(process.execPath), 'update-state.json'), 'utf8'));
    return { enabled, installed: true, current: st.current || VERSION, available: st.available || null, lastCheckAt: st.lastCheckAt || null, lastResult: st.lastResult || null, lastError: st.lastError || null, pending: st.pending ? st.pending.version : null };
  } catch (e) {
    return { enabled, installed: true, current: VERSION, lastCheckAt: null };
  }
}

function testPageHtml(name, profile) {
  const safe = String(name).replace(/</g, '&lt;');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:Tahoma,"Segoe UI",Arial,sans-serif;margin:0;padding:6px 4px;color:#000}
    h1{font-size:22px;margin:0 0 2px;text-align:center;letter-spacing:1px}
    .c{text-align:center}.s{font-size:11px}.rule{border-top:2px dashed #000;margin:8px 0}
    table{width:100%;border-collapse:collapse;font-size:13px}td{padding:2px 0}td.r{text-align:right}
    .ar{direction:rtl;text-align:right;font-size:15px}
    .bar{height:14px;background:repeating-linear-gradient(90deg,#000 0 2px,#fff 2px 4px)}
    .big{font-size:28px;font-weight:bold;text-align:center}
  </style></head><body>
    <h1>PRINT TEST</h1><div class="c s">Softwari Print Agent ${VERSION}</div><div class="rule"></div>
    <table>
      <tr><td>Printer</td><td class="r">${safe}</td></tr>
      <tr><td>Mode</td><td class="r">${profile.mode === 'escpos' ? 'Fast ESC/POS' : 'Windows driver'}</td></tr>
      <tr><td>Paper</td><td class="r">${profile.paperMm} mm</td></tr>
      <tr><td>Time</td><td class="r">${new Date().toLocaleString()}</td></tr>
    </table><div class="rule"></div>
    <div class="ar">اختبار الطباعة - الطابعة تعمل بشكل صحيح</div>
    <div class="ar">٠١٢٣٤٥٦٧٨٩ ريال</div><div class="rule"></div>
    <div class="big">OK 123</div><div class="bar"></div><div class="rule"></div>
    <div class="c s">Sharp text and a clean cut = printer ready.</div>
  </body></html>`;
}

function run() {
  const log = createLogger('agent', { echo: !process.send });
  const startedAt = Date.now();
  const cfg = config.load(log);
  log.info(`${PRODUCT} ${VERSION} starting (pid ${process.pid}, data ${DATA_DIR})`);
  requestHousekeeping(log);

  process.on('uncaughtException', (error) => {
    log.error('FATAL uncaught exception, restarting:', error);
    setTimeout(() => process.exit(1), 100);
  });
  process.on('unhandledRejection', (error) => log.error('unhandled rejection:', error));

  let spool = null;
  if (IS_WIN) {
    const { SpoolPool } = require('./spool/pool');
    spool = new SpoolPool({ log, outputTimeoutMs: cfg.print.outputTimeoutMs });
  }
  const registry = new PrinterRegistry({ log, spool });
  const renderer = new Renderer(log);
  const executor = new Executor({ log, registry, spool, renderer });

  const recentJobs = [];
  const blocked = new Map();
  /** POS websites that reached this agent (origin -> last contact per kind). Max 20, newest kept. */
  const sites = new Map();
  const drawerRequests = new Map(); // request_id -> { at, promise }
  let lastJobAt = 0;
  let jobSeq = 0;
  let supervisorInfo = null;

  const lanes = new LaneManager({
    log,
    maxQueue: () => Number(config.get().print.maxQueue) || 60,
    jobTtlMs: () => Number(config.get().print.jobTtlMs) || 120000,
    drawerTtlMs: () => 30000,
    execute: (job) => executor.execute(job),
    probe: (name) => executor.probe(name),
    onResult: (lane, job, result) => {
      lastJobAt = Date.now();
      recentJobs.unshift({
        id: job.id,
        at: Date.now(),
        printer: job.printerName,
        doc: job.doc,
        kind: job.kind,
        ok: Boolean(result.ok),
        reason: result.ok ? 'ok' : result.reason,
        message: result.ok ? '' : result.message || '',
        ms: result.ms || 0,
        route: result.route || '',
      });
      if (recentJobs.length > 150) recentJobs.length = 150;
      if (result.ok) log.info(`printed ${job.kind} "${job.doc}" on "${job.printerName}" via ${result.route} in ${result.ms} ms`);
      else log.warn(`FAILED ${job.kind} "${job.doc}" on "${job.printerName}": ${result.reason} ${result.message || ''}`);
    },
  });

  const health = new HealthMonitor({ registry, lanes, log });
  executor.health = health;

  async function resolvePrinter(name) {
    if (!name || typeof name !== 'string') throw new HttpError(400, 'No printer given');
    const desc = await registry.findOrRefresh(name);
    if (!desc) throw new HttpError(404, `Printer "${name}" is not installed on this PC`, { reason: 'not_found' });
    return desc;
  }

  /** Wait for the job, but answer within respondWithinMs (the POS gives up after 8 s). */
  async function answer(job, promise) {
    const within = Number(config.get().print.respondWithinMs) || 6000;
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), within);
    });
    const result = await Promise.race([promise, late]);
    clearTimeout(timer);
    if (!result) return { status: 202, payload: { status: 'success', ok: true, queued: true, job: job.id, message: 'Printing (queued)' } };
    if (result.ok) return { status: 200, payload: { status: 'success', ok: true, job: job.id, ms: result.ms, route: result.route } };
    return { status: statusFor(result.reason), payload: { status: 'error', ok: false, job: job.id, reason: result.reason, message: result.message } };
  }

  async function print(body, ctx) {
    const b = body || {};
    const html = b.data != null ? b.data : b.html != null ? b.html : b.content;
    const type = String(b.type || 'html').toLowerCase();
    if (html == null || html === '') throw new HttpError(400, 'Nothing to print (empty data)');
    const desc = await resolvePrinter(b.printer || b.printerName || b.printer_name);
    const job = {
      id: ++jobSeq,
      printerName: desc.name,
      doc: String(b.inv_no || b.name || b.doc || 'ticket').slice(0, 120),
      profile: registry.profile(desc, { dot: b.dot === true || b.dot === 'true' }),
      baseUrl: ctx.origin && /^https?:\/\//i.test(ctx.origin) ? ctx.origin : '',
      expiresAt: ctx.expiresAt || null,
    };
    if (type === 'raw' || type === 'escpos' || type === 'base64') {
      job.kind = 'raw';
      job.bytes = Buffer.from(String(html), 'base64');
    } else if (type === 'text' || type === 'txt') {
      job.kind = 'text';
      job.text = String(html);
    } else {
      job.kind = 'html';
      job.html = String(html);
    }
    const completion = lanes.lane(desc.name).submit(job);
    if (ctx.waitForCompletion) return completion;
    return answer(job, completion);
  }

  const direct = new DirectPrintClient({
    dataDir: DATA_DIR,
    log,
    submit: async (body, context) => {
      try {
        return await print(body, context);
      } catch (error) {
        if (error instanceof HttpError) return { ok: false, reason: error.extra.reason || 'invalid_ticket', message: error.message };
        throw error;
      }
    },
    printers: async () => {
      await registry.refresh();
      return registry.all().map((p) => ({ printerName: p.name }));
    },
  });

  async function openDrawer(body) {
    const b = body || {};
    const requestId = String(b.request_id || b.requestId || '').trim();
    const desc = await resolvePrinter(b.printer || b.printerName);
    const now = Date.now();
    for (const [id, v] of drawerRequests) if (now - v.at > 10 * 60 * 1000) drawerRequests.delete(id);
    if (requestId && drawerRequests.has(requestId)) {
      const prev = await drawerRequests.get(requestId).promise;
      if (prev.ok) return { status: 200, payload: { ok: true, status: 'success', duplicate: true } };
    }
    const job = {
      id: ++jobSeq,
      kind: 'drawer',
      printerName: desc.name,
      doc: `Cash drawer${b.reference ? ` (${b.reference})` : ''}`,
      profile: registry.profile(desc, {}),
    };
    const promise = lanes.lane(desc.name).submit(job);
    if (requestId) drawerRequests.set(requestId, { at: now, promise });
    const result = await promise;
    if (result.ok) return { status: 200, payload: { ok: true, status: 'success', duplicate: false, ms: result.ms } };
    if (requestId) drawerRequests.delete(requestId);
    return { status: statusFor(result.reason), payload: { ok: false, status: 'error', reason: result.reason, message: result.message } };
  }

  function printerView(desc) {
    const profile = registry.profile(desc, {});
    const lane = lanes.get(desc.name);
    return Object.assign({}, desc, {
      ip: profile.ip,
      profile,
      settings: config.printerSettings(desc.name),
      lane: lane ? lane.info() : null,
      health: health.of(desc),
    });
  }

  async function admin(action, body) {
    const b = body || {};
    switch (action) {
      case 'direct-pair':
        try {
          return { direct: await direct.pair(b.code, b.server) };
        } catch (error) {
          throw new HttpError(400, error.message);
        }
      case 'direct-disconnect':
        try {
          return { direct: direct.disconnect() };
        } catch (error) {
          throw new HttpError(400, error.message);
        }
      case 'printer': {
        if (!b.name) throw new HttpError(400, 'name required');
        const settings = config.updatePrinter(b.name, b.patch || {}, log);
        log.info(`settings for "${b.name}" changed: ${JSON.stringify(b.patch || {})}`);
        return { settings };
      }
      case 'test': {
        const desc = await resolvePrinter(b.name);
        const profile = registry.profile(desc, {});
        const job = { id: ++jobSeq, kind: 'html', printerName: desc.name, doc: 'Test page', profile, html: testPageHtml(desc.name, profile), baseUrl: '' };
        return { result: await lanes.lane(desc.name).submit(job) };
      }
      case 'check-updates': {
        if (!IS_WIN || !isSea()) throw new HttpError(400, 'Updates are checked on installed Windows PCs only');
        const r = spawnSync('schtasks.exe', ['/Run', '/TN', UPDATER_TASK], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
        if (r.status !== 0) throw new HttpError(500, `Could not start the update check: ${String(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`);
        log.info('update check requested from status page');
        return { started: true };
      }
      case 'refresh':
        await registry.refresh();
        return { count: registry.all().length };
      case 'restart':
        log.info('restart requested from status page');
        setTimeout(() => shutdown(EXIT_RESTART), 300);
        return {};
      case 'network-printer': {
        const c = config.get();
        const name = String(b.name || '').trim();
        if (b.action === 'add') {
          const ip = String(b.ip || '').trim();
          if (!name || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new HttpError(400, 'Name and a valid IP address are required');
          c.networkPrinters = c.networkPrinters.filter((p) => p.name.toLowerCase() !== name.toLowerCase());
          c.networkPrinters.push({ name, ip, port: Number(b.port) || 9100, paperMm: Number(b.paperMm) || 80 });
        } else {
          c.networkPrinters = c.networkPrinters.filter((p) => p.name.toLowerCase() !== name.toLowerCase());
        }
        config.save(c, log);
        return {};
      }
      case 'drawer-origin': {
        const c = config.get();
        const origin = String(b.origin || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^\s/]+$/i.test(origin)) throw new HttpError(400, 'Enter a site like https://name.softwari.com');
        if (b.action === 'add') {
          if (!c.drawerOrigins.includes(origin)) c.drawerOrigins.push(origin);
          blocked.delete(origin);
        } else {
          c.drawerOrigins = c.drawerOrigins.filter((o) => o !== origin);
        }
        config.save(c, log);
        return {};
      }
      default:
        throw new HttpError(404, `Unknown action ${action}`);
    }
  }

  const app = {
    log,
    me: () => ({ status: 'success', ok: true, agent: PRODUCT, version: VERSION, printers: registry.all().length, renderer: renderer.info().state }),
    printersForPos: async () => {
      if (Date.now() - registry.listedAt > 5000) await registry.refresh();
      return registry.all().map((p) => ({
        printerName: p.name,
        name: p.name,
        isDefault: Boolean(p.isDefault),
        status: p.down ? 'offline' : 'ready',
        connection: p.source === 'network' || registry.profile(p, {}).ip ? 'network' : 'local',
      }));
    },
    /** Per-printer health for the POS Print Settings page. Details only for trusted POS sites. */
    printerHealth: async (trusted) => ({
      status: 'success',
      ok: true,
      agent: PRODUCT,
      version: VERSION,
      checkedAt: Date.now(),
      printers: registry.all().map((d) => {
        const h = health.of(d);
        const lane = lanes.get(d.name);
        const prof = registry.profile(d, {});
        const base = { printerName: d.name, state: h.state };
        if (!trusted) return base;
        return Object.assign(base, {
          reason: h.reason || '',
          since: h.since || null,
          connection: d.source === 'network' || prof.ip ? 'network' : /^usb/i.test(d.port || '') ? 'usb' : d.shared ? 'shared' : 'local',
          mode: prof.mode,
          paperMm: prof.paperMm,
          printed: lane ? lane.stats.ok : 0,
          failed: lane ? lane.stats.failed : 0,
          lastPrintedAt: lane ? lane.stats.lastOkAt || null : null,
        });
      }),
    }),
    print,
    openDrawer,
    admin,
    blockedOrigin: (origin) => {
      const b = blocked.get(origin) || { origin, count: 0, at: 0 };
      b.count += 1;
      b.at = Date.now();
      blocked.set(origin, b);
      log.warn(`cash drawer request from ${origin} blocked (not in allowed sites)`);
    },
    noteSite: (origin, kind) => {
      const key = String(origin).slice(0, 200);
      let s = sites.get(key);
      if (!s) {
        if (sites.size >= 20) {
          const oldest = [...sites.values()].sort((a, b) => a.lastAt - b.lastAt)[0];
          sites.delete(oldest.origin);
        }
        s = { origin: key, firstAt: Date.now(), lastAt: 0, me: 0, list: 0, print: 0, drawer: 0, lists: 0, prints: 0 };
        sites.set(key, s);
        log.info(`POS site connected: ${key}`);
      }
      const now = Date.now();
      s.lastAt = now;
      s[kind] = now;
      if (kind === 'list') s.lists += 1;
      if (kind === 'print') s.prints += 1;
    },
    status: async () => ({
      agent: {
        version: VERSION,
        pid: process.pid,
        port: config.get().port,
        uptimeMs: Date.now() - startedAt,
        dataDir: DATA_DIR,
        memoryMb: Math.round(process.memoryUsage().rss / 1048576),
      },
      supervisor: supervisorInfo,
      updates: updateStatus(),
      direct: direct.info(),
      renderer: renderer.info(),
      spooler: spool ? spool.info() : null,
      printers: registry.all().map(printerView),
      listError: registry.listError,
      install: { dir: APP_DIR, missing: INSTALL_MISSING },
      recentJobs: recentJobs.slice(0, 100),
      drawerOrigins: config.get().drawerOrigins,
      blockedOrigins: Array.from(blocked.values()),
      now: Date.now(),
      sites: [...sites.values()]
        .sort((a, b) => b.lastAt - a.lastAt)
        .map((s) => Object.assign({}, s, { drawerAllowed: originMatches(s.origin, config.get().drawerOrigins) })),
      logs: log.recent(200),
    }),
  };

  const { makeServer } = createHttpServer(app);
  const servers = [];
  let bound = false;
  let bindNotedAt = 0;

  function listenOn(host) {
    return new Promise((resolve, reject) => {
      const server = makeServer();
      server.once('error', reject);
      server.listen(config.get().port, host, () => {
        server.removeListener('error', reject);
        server.on('error', (e) => log.error(`server ${host} error:`, e.message));
        servers.push(server);
        resolve(server);
      });
    });
  }

  async function bind() {
    const hosts = config.get().listenLan ? ['0.0.0.0'] : ['127.0.0.1'];
    try {
      for (const h of hosts) await listenOn(h);
      bound = true;
      log.info(`listening on http://localhost:${config.get().port} (${hosts.join(', ')})`);
      // IPv6 loopback too, so "localhost" never waits on a failed ::1 attempt.
      if (!config.get().listenLan) listenOn('::1').catch(() => {});
      if (INSTALL_MISSING.length) {
        log.error(`this installation is damaged: missing ${INSTALL_MISSING.join(', ')} in ${APP_DIR}. Printers cannot be used until it is repaired.`);
        requestRepair(log);
      }
      registry.start();
      direct.start();
      health.start();
      renderer.warm();
    } catch (error) {
      servers.splice(0).forEach((s) => s.close());
      if (Date.now() - bindNotedAt > 60000) {
        bindNotedAt = Date.now();
        log.error(
          error.code === 'EADDRINUSE'
            ? `port ${config.get().port} is used by another program (old print agent?). Retrying every 5 s.`
            : `cannot listen on port ${config.get().port}: ${error.message}`
        );
      }
      setTimeout(bind, 5000);
    }
  }

  function beat() {
    if (!process.send || !process.connected) return;
    try {
      process.send({ t: 'hb', rss: process.memoryUsage().rss, bound, busy: lanes.busy() });
    } catch (e) {
      /* ignore */
    }
  }
  setInterval(beat, 2000);
  beat();

  let shuttingDown = false;
  function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    direct.stop();
    servers.forEach((s) => s.close());
    const deadline = Date.now() + 5000;
    const wait = () => {
      if (!lanes.busy() || Date.now() > deadline) process.exit(code);
      else setTimeout(wait, 100);
    };
    wait();
  }

  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'shutdown') shutdown(EXIT_RESTART);
    if (msg.t === 'supervisor') supervisorInfo = msg.info;
  });
  process.on('disconnect', () => {
    log.warn('supervisor disconnected; exiting so a fresh supervisor can take over');
    shutdown(0);
  });

  // Daily quiet restart (03:00-05:00, idle, up > 20 h) keeps PCs that never reboot fresh.
  setInterval(() => {
    if (!config.get().maintenanceRestart || !process.send) return;
    const h = new Date().getHours();
    if (Date.now() - startedAt > 20 * 3600 * 1000 && h >= 3 && h < 5 && Date.now() - lastJobAt > 10 * 60 * 1000 && !lanes.busy()) {
      log.info('maintenance restart');
      shutdown(EXIT_RESTART);
    }
  }, 5 * 60 * 1000).unref();

  bind();
}

module.exports = { run, EXIT_RESTART };
