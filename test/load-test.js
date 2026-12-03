'use strict';
/**
 * Rush-hour load test: many simulated network printers on ONE agent, real headless browser.
 *   SPA_BROWSER=/path/to/chrome node test/load-test.js [spike|rush|slowlogo|all]
 *
 *   spike     one ticket to every printer at the same moment
 *   rush      LOAD_ORDERS orders over LOAD_SECONDS; each order = receipt + 3-5 kitchen stations
 *   slowlogo  30 tickets at once whose logo host never answers (every render waits for it)
 *   mixed     the rush, with 3 unplugged printers and the store logo on a host that never answers
 *
 * Env: LOAD_PRINTERS (50), LOAD_ORDERS (60), LOAD_SECONDS (20), LOAD_PAGES (unset = agent default)
 * Pass = every ticket reaches its printer, nothing fails or expires, the renderer never restarts.
 * Each phase runs on a fresh agent so the numbers do not mix.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fake = require('./fake-printer');

const PRINTERS = Number(process.env.LOAD_PRINTERS) || 50;
const ORDERS = Number(process.env.LOAD_ORDERS) || 60;
const SECONDS = Number(process.env.LOAD_SECONDS) || 20;
const PAGES = process.env.LOAD_PAGES ? Number(process.env.LOAD_PAGES) : null;
const PORT = 12282;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { 'X-Agent-Admin': '1' };
const PRINTER_PORT0 = 19300;
const LOGO_PORT = 19290;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Deterministic random numbers so every run sends the same orders. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const stationName = (i) => `Station ${String(i + 1).padStart(2, '0')}`;

const LOGO = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" rx="12" fill="#222"/><text x="100" y="52" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">LOGO</text></svg>'
).toString('base64')}`;

const ITEMS = [
  ['Chicken Shawarma', 'شاورما دجاج'],
  ['Mixed Grill', 'مشاوي مشكلة'],
  ['Fattoush', 'فتوش'],
  ['Hummus', 'حمص'],
  ['Lemon Mint', 'ليمون بالنعناع'],
  ['Kunafa', 'كنافة'],
  ['Falafel Plate', 'طبق فلافل'],
  ['Arabic Coffee', 'قهوة عربية'],
];

function ticket(order, station, logo, rand) {
  const lines = [];
  const count = 2 + Math.floor(rand() * 6);
  for (let i = 0; i < count; i += 1) {
    const [en, ar] = ITEMS[Math.floor(rand() * ITEMS.length)];
    lines.push(`<tr><td>${1 + Math.floor(rand() * 3)} x ${en}<div class="ar">${ar}</div></td><td class="r">${(8 + rand() * 30).toFixed(2)}</td></tr>`);
    if (rand() < 0.3) lines.push('<tr><td>&nbsp;&nbsp;- no onion / بدون بصل</td><td></td></tr>');
  }
  return `<html><head><meta charset="utf-8"><style>
    body{margin:0}.t{font-family:Tahoma,sans-serif;padding:3px 5px;color:#000}
    .logo{max-width:64mm;max-height:30mm;display:block;margin:4px auto}
    h2{text-align:center;margin:4px 0;font-size:24px}.c{text-align:center}
    table{width:100%;font-size:14px;border-collapse:collapse}td{padding:2px 0;vertical-align:top}td.r{text-align:right}
    .ar{direction:rtl;text-align:right;font-size:15px}hr{border:0;border-top:2px dashed #000}
  </style></head><body><div class="t">
    <img class="logo" src="${logo}"><h2>${station}</h2>
    <div class="c">Order #${order} - Table ${1 + (order % 40)}</div><hr>
    <table>${lines.join('')}</table><hr><div class="c">${new Date().toISOString()}</div>
  </div></body></html>`;
}

/** Linux: total memory of the supervisor and everything it started (agent, renderer, browser). */
function treeMemory(rootPid) {
  try {
    const parent = new Map();
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        parent.set(Number(name), ppid);
      } catch (e) {
        /* exited */
      }
    }
    const inTree = (pid) => {
      for (let p = pid, n = 0; p && n < 50; p = parent.get(p), n += 1) if (p === rootPid) return true;
      return false;
    };
    let kb = 0;
    let procs = 0;
    for (const pid of parent.keys()) {
      if (!inTree(pid)) continue;
      try {
        const m = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
        if (m) kb += Number(m[1]);
        procs += 1;
      } catch (e) {
        /* exited */
      }
    }
    return { mb: Math.round(kb / 1024), procs };
  } catch (e) {
    return { mb: 0, procs: 0 };
  }
}

async function req(method, p, body, headers) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = text;
  }
  return { status: r.status, json };
}

async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch (e) {
      /* not yet */
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/** Orders for a phase: [{ at: msFromStart, printer: index, html }]. */
function plan(phase) {
  const rand = rng(42);
  const out = [];
  if (phase === 'spike') {
    for (let i = 0; i < PRINTERS; i += 1) out.push({ at: 0, printer: i, html: ticket(1000 + i, stationName(i), LOGO, rand) });
  } else if (phase === 'rush' || phase === 'mixed') {
    for (let o = 0; o < ORDERS; o += 1) {
      const at = Math.round((o * SECONDS * 1000) / ORDERS);
      const stations = new Set([0]);
      const want = 1 + Math.min(PRINTERS - 1, 3 + Math.floor(rand() * 3));
      while (stations.size < want) stations.add(1 + Math.floor(rand() * (PRINTERS - 1)));
      // mixed: the store logo comes from a host that stopped answering
      const logo = phase === 'mixed' ? `http://127.0.0.1:${LOGO_PORT}/store-logo.png` : LOGO;
      for (const s of stations) out.push({ at, printer: s, html: ticket(2000 + o, stationName(s), logo, rand) });
    }
  } else if (phase === 'slowlogo') {
    const n = Math.min(30, PRINTERS);
    for (let i = 0; i < n; i += 1) {
      out.push({ at: 0, printer: i, html: ticket(3000 + i, stationName(i), `http://127.0.0.1:${LOGO_PORT}/logo.png?n=${i}`, rand) });
    }
  }
  return out;
}

async function runPhase(phase) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `spa-load-${phase}-`));
  const cfg = {
    port: PORT,
    controlPort: PORT + 1,
    browserPath: process.env.SPA_BROWSER,
    maintenanceRestart: false,
    networkPrinters: Array.from({ length: PRINTERS }, (_, i) => ({ name: stationName(i), ip: '127.0.0.1', port: PRINTER_PORT0 + i, paperMm: i % 7 === 6 ? 58 : 80 })),
  };
  if (PAGES) cfg.render = { pages: PAGES };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg));

  // mixed: three stations are unplugged (nothing listens on their port).
  const dead = new Set(phase === 'mixed' ? [7, 19, 33].filter((i) => i < PRINTERS) : []);
  const printers = Array.from({ length: PRINTERS }, (_, i) =>
    dead.has(i) ? { jobs: [], server: { close() {} } } : fake.start({ port: PRINTER_PORT0 + i, out: path.join(dataDir, 'out'), png: false })
  );
  // A logo host that accepts the connection and never answers (overloaded CDN, dead tunnel).
  const hanging = new Set();
  const logoServer = http.createServer((q, s) => {
    hanging.add(s);
    s.on('close', () => hanging.delete(s));
  });
  logoServer.listen(LOGO_PORT, '127.0.0.1');

  const sup = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main.js')], {
    env: Object.assign({}, process.env, { SPA_DATA_DIR: dataDir }),
    stdio: 'ignore',
  });

  const memory = { peakMb: 0, peakProcs: 0, idleMb: 0 };
  let sampler = null;
  const result = { phase, tickets: 0 };
  try {
    await waitFor(async () => (await req('GET', '/me')).status === 200, 30000, 'agent /me');
    await waitFor(async () => (await req('GET', '/api/status', null, ADMIN)).json.renderer.state === 'ready', 90000, 'renderer');
    await sleep(1500); // warm-up ticket done
    const idle = treeMemory(sup.pid);
    memory.idleMb = idle.mb;
    sampler = setInterval(() => {
      const m = treeMemory(sup.pid);
      memory.peakMb = Math.max(memory.peakMb, m.mb);
      memory.peakProcs = Math.max(memory.peakProcs, m.procs);
    }, 500);
    const before = (await req('GET', '/api/status', null, ADMIN)).json.renderer;

    const jobs = plan(phase);
    result.tickets = jobs.length;
    const submits = Array.from({ length: PRINTERS }, () => []);
    const answers = { ok: 0, queued: 0, error: 0, statuses: {} };
    const t0 = Date.now();
    const pending = [];
    for (const job of jobs) {
      const wait = t0 + job.at - Date.now();
      if (wait > 0) await sleep(wait);
      submits[job.printer].push(Date.now());
      pending.push(
        req('POST', '/print', { printer: stationName(job.printer), inv_no: `${phase}-${job.printer}`, data: job.html, type: 'html' }, { Origin: 'https://load.softwari.com' })
          .then((r) => {
            answers.statuses[r.status] = (answers.statuses[r.status] || 0) + 1;
            if (r.status === 200) answers.ok += 1;
            else if (r.status === 202) answers.queued += 1;
            else answers.error += 1;
          })
          .catch(() => {
            answers.error += 1;
            answers.statuses.network = (answers.statuses.network || 0) + 1;
          })
      );
    }
    result.submitSeconds = Math.round((Date.now() - t0) / 100) / 10;

    // Done when every lane has finished every ticket (printed, failed or dropped).
    let finished = 0;
    let status = null;
    const end = Date.now() + 200000;
    while (Date.now() < end) {
      status = (await req('GET', '/api/status', null, ADMIN)).json;
      finished = status.printers.reduce((n, p) => n + (p.lane ? p.lane.stats.ok + p.lane.stats.failed + p.lane.stats.dropped : 0), 0);
      if (finished >= jobs.length) break;
      await sleep(500);
    }
    await Promise.all(pending);
    await sleep(500);
    result.allDoneSeconds = Math.round((Date.now() - t0) / 100) / 10;
    result.timedOut = finished < jobs.length;

    const received = printers.reduce((n, p) => n + p.jobs.length, 0);
    const toDead = [...dead].reduce((n, i) => n + submits[i].length, 0);
    const latencies = [];
    let unpaired = 0;
    printers.forEach((p, i) => {
      if (dead.has(i)) return;
      // Lanes are FIFO per printer: the k-th ticket received is the k-th submitted.
      if (p.jobs.length !== submits[i].length) {
        unpaired += 1;
        return;
      }
      p.jobs.forEach((j, k) => latencies.push(j.at - submits[i][k]));
    });
    latencies.sort((a, b) => a - b);

    const logFile = fs.readdirSync(path.join(dataDir, 'logs')).find((f) => f.startsWith('agent-'));
    const log = logFile ? fs.readFileSync(path.join(dataDir, 'logs', logFile), 'utf8') : '';
    const reasons = {};
    for (const m of log.matchAll(/FAILED \w+ ".*?" on ".*?": (\S+)/g)) reasons[m[1]] = (reasons[m[1]] || 0) + 1;
    const r = status.renderer;

    // Tickets for unplugged printers must fail as "offline" (fast), never print and never hang.
    const offline = (reasons.offline || 0) + (reasons.printer_offline || 0) + (reasons.refused_no_fallback || 0);
    Object.assign(result, {
      printed: received,
      failed: result.tickets - toDead - received,
      toDeadPrinters: toDead,
      deadFailedOffline: offline,
      failReasons: reasons,
      http: answers,
      latencyMs: { p50: pct(latencies, 50), p90: pct(latencies, 90), p99: pct(latencies, 99), max: latencies[latencies.length - 1] || null },
      printersWithLostTickets: unpaired,
      renderer: {
        pages: r.readyInfo ? r.readyInfo.pages : null,
        restarts: (log.match(/\[renderer\] restarting:/g) || []).length,
        timeouts: r.timeouts - before.timeouts,
        crashes: r.crashes - before.crashes,
        retries: (log.match(/retrying once on a fresh renderer/g) || []).length,
      },
      memory,
    });
    result.pass = !result.timedOut && result.failed === 0 && result.renderer.restarts === 0 && offline === toDead;
    return result;
  } finally {
    if (sampler) clearInterval(sampler);
    sup.kill('SIGTERM');
    // Let the old browser fully exit, so it does not compete with the next phase for CPU.
    await sleep(6000);
    for (const s of hanging) s.destroy();
    logoServer.close();
    printers.forEach((p) => p.server.close());
    if (!process.env.LOAD_KEEP) fs.rmSync(dataDir, { recursive: true, force: true });
    else console.log(`kept ${dataDir}`);
  }
}

function report(r) {
  const lat = r.latencyMs;
  console.log(`\n=== ${r.phase.toUpperCase()}: ${r.pass ? 'PASS' : 'FAIL'} ===`);
  console.log(`tickets ${r.tickets} sent in ${r.submitSeconds}s -> printed ${r.printed}, failed ${r.failed}${r.timedOut ? ' (TIMED OUT waiting)' : ''}; all done after ${r.allDoneSeconds}s`);
  if (r.toDeadPrinters) console.log(`unplugged printers: ${r.toDeadPrinters} tickets, ${r.deadFailedOffline} reported offline`);
  if (Object.keys(r.failReasons).length) console.log(`failure reasons: ${JSON.stringify(r.failReasons)}`);
  console.log(`POS answers: ${r.http.ok} printed, ${r.http.queued} still printing (202), ${r.http.error} errors ${JSON.stringify(r.http.statuses)}`);
  console.log(`submit -> paper: p50 ${lat.p50} ms, p90 ${lat.p90} ms, p99 ${lat.p99} ms, max ${lat.max} ms`);
  console.log(`renderer: ${r.renderer.pages} pages, ${r.renderer.restarts} restarts, ${r.renderer.timeouts} timeouts, ${r.renderer.crashes} crashes, ${r.renderer.retries} retries`);
  console.log(`memory (agent tree): idle ${r.memory.idleMb} MB, peak ${r.memory.peakMb} MB, ${r.memory.peakProcs} processes`);
}

async function main() {
  if (!process.env.SPA_BROWSER) throw new Error('set SPA_BROWSER to a Chrome/Chromium/Edge executable');
  const which = process.argv[2] || 'all';
  const phases = which === 'all' ? ['spike', 'rush', 'slowlogo', 'mixed'] : [which];
  console.log(`${PRINTERS} printers; rush = ${ORDERS} orders in ${SECONDS}s; pages ${PAGES || 'default'}`);
  const results = [];
  for (const phase of phases) {
    const r = await runPhase(phase);
    report(r);
    results.push(r);
  }
  if (process.env.LOAD_JSON) fs.writeFileSync(process.env.LOAD_JSON, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} phases passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('LOAD TEST ERROR', error.message);
  process.exit(1);
});
