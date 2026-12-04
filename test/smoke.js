'use strict';
/**
 * End-to-end test with simulated network printers. Run one phase at a time to stay light:
 *   SPA_BROWSER=/path/to/chrome node test/smoke.js api        POS API, isolation, drawer, burst
 *   SPA_BROWSER=/path/to/chrome node test/smoke.js recovery   renderer crash + agent crash
 *   SPA_BROWSER=/path/to/chrome node test/smoke.js freeze     frozen agent is replaced
 * Output PNGs: $TMPDIR/spa-smoke-out
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fake = require('./fake-printer');

const phase = process.argv[2] || 'api';
const PORT = 12182;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { 'X-Agent-Admin': '1' };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-smoke-'));
const outDir = path.join(os.tmpdir(), 'spa-smoke-out', phase);
fs.rmSync(outDir, { recursive: true, force: true });

const results = [];
function check(name, cond, detail) {
  results.push(Boolean(cond));
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, p, body, headers) {
  const t0 = Date.now();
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
  return { status: r.status, json, ms: Date.now() - t0, headers: r.headers };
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

const LOGO = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" rx="12" fill="#222"/><text x="100" y="52" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif">LOGO</text></svg>'
).toString('base64')}`;

function kot(n) {
  return `<html><head><style>
    .print-container{font-family:sans-serif;padding:3px 5px}
    .store-image{max-width:64mm;max-height:38mm;display:block;margin:4px auto 6px}
    .qr{width:75mm;height:20mm;background:repeating-linear-gradient(90deg,#000 0 6px,#fff 6px 12px);margin:0 auto}
    table{width:100%;font-size:14px;border-collapse:collapse} td.r{text-align:right}
  </style></head><body><div class="print-container">
    <img class="store-image" src="${LOGO}"><h2 style="text-align:center;margin:4px 0">KOT #${n}</h2>
    <div style="text-align:center">Table 8 + 9 - Dine in</div><hr>
    <table><tr><td>2 x Chicken Shawarma</td><td class="r">24.00</td></tr><tr><td>&nbsp;&nbsp;- no garlic</td><td></td></tr>
    <tr><td>1 x Lemon Mint</td><td class="r">12.00</td></tr></table><div class="qr"></div>
  </div></body></html>`;
}

async function agentPid() {
  return (await req('GET', '/api/status', null, ADMIN)).json.agent.pid;
}

async function main() {
  if (!process.env.SPA_BROWSER) throw new Error('set SPA_BROWSER to a Chrome/Chromium/Edge executable');
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      port: PORT,
      controlPort: PORT + 1,
      browserPath: process.env.SPA_BROWSER,
      render: { pages: 1 },
      networkPrinters: [
        { name: 'Kitchen', ip: '127.0.0.1', port: 19101, paperMm: 80 },
        { name: 'Receipt', ip: '127.0.0.1', port: 19102, paperMm: 80 },
        { name: 'Bar 58', ip: '127.0.0.1', port: 19103, paperMm: 58 },
        { name: 'Dead', ip: '127.0.0.1', port: 19199, paperMm: 80 },
      ],
    })
  );
  const kitchen = fake.start({ port: 19101, out: path.join(outDir, 'kitchen') });
  const receipt = fake.start({ port: 19102, out: path.join(outDir, 'receipt') });
  const bar = fake.start({ port: 19103, out: path.join(outDir, 'bar58') });
  // SPA_SMOKE_EXE: test a packaged single-executable build instead of the source tree.
  const exe = process.env.SPA_SMOKE_EXE;
  const sup = spawn(exe || process.execPath, exe ? [] : [path.join(__dirname, '..', 'src', 'main.js')], {
    env: Object.assign({}, process.env, { SPA_DATA_DIR: dataDir, SPA_HEALTH_INTERVAL_MS: '3000' }),
    stdio: 'ignore',
  });

  try {
    await waitFor(async () => (await req('GET', '/me')).status === 200, 20000, 'agent /me');
    await waitFor(async () => (await req('GET', '/api/status', null, ADMIN)).json.renderer.state === 'ready', 60000, 'renderer');

    if (phase === 'api') {
      const me = await req('GET', '/me');
      check('GET /me answers like the old agent', me.json.status === 'success');
      const pr = await req('GET', '/getPrinters');
      const names = (pr.json.data || []).map((p) => p.printerName);
      check('GET /getPrinters -> data[].printerName', ['Kitchen', 'Receipt', 'Bar 58', 'Dead'].every((n) => names.includes(n)), names.join(', ')); // Windows adds its own (PDF, XPS)

      const pre = await fetch(`${BASE}/print`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://hundred-coffee.softwari.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      check('CORS + Private Network preflight', pre.status === 204 && pre.headers.get('access-control-allow-private-network') === 'true');

      const first = await req('POST', '/print', { printer: 'Kitchen', inv_no: 'KOT-1', data: kot(1), dot: false, type: 'html' }, { Origin: 'https://hundred-coffee.softwari.com' });
      // 202 = accepted and still printing (agent answers within 6 s by design; first ticket warms caches)
      check('POST /print prints a KOT', (first.status === 200 || first.status === 202) && first.json.status === 'success', `${first.status} in ${first.ms} ms${first.json.route ? ` via ${first.json.route}` : ''}`);
      const b58 = await req('POST', '/print', { printer: 'bar 58', inv_no: 'BAR-1', data: kot(2) });
      check('case-insensitive name, 58 mm printer', b58.status === 200, `${b58.ms} ms`);

      const t0 = Date.now();
      const [dead, ok1, ok2] = await Promise.all([
        req('POST', '/print', { printer: 'Dead', inv_no: 'X', data: kot(3) }),
        req('POST', '/print', { printer: 'Receipt', inv_no: 'R-1', data: kot(4) }),
        req('POST', '/print', { printer: 'Kitchen', inv_no: 'KOT-2', data: kot(5) }),
      ]);
      check('dead printer fails fast (503)', dead.status === 503 && dead.ms < 3000, `${dead.ms} ms: ${dead.json.message}`);
      check('healthy printers unaffected', ok1.status === 200 && ok2.status === 200, `receipt ${ok1.ms} ms, kitchen ${ok2.ms} ms, all ${Date.now() - t0} ms`);
      const dead2 = await req('POST', '/print', { printer: 'Dead', inv_no: 'X2', data: kot(6) });
      check('next job to dead printer is instant', dead2.status === 503 && dead2.ms < 300, `${dead2.ms} ms`);

      const t1 = Date.now();
      const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => req('POST', '/print', { printer: i % 2 ? 'Kitchen' : 'Receipt', inv_no: `B-${i}`, data: kot(100 + i) })));
      check('burst of 8 tickets accepted', burst.every((r) => r.status === 200 || r.status === 202), `${Date.now() - t1} ms total`);
      check('unknown printer -> 404', (await req('POST', '/print', { printer: 'Nope', data: '<p>x</p>' })).status === 404);

      const d1 = await req('POST', '/openDrawer', { printer: 'Receipt', request_id: 'pay-1' }, { Origin: 'https://a.solutionpos.co' });
      const d2 = await req('POST', '/openDrawer', { printer: 'Receipt', request_id: 'pay-1' }, { Origin: 'https://a.solutionpos.co' });
      const d3 = await req('POST', '/openDrawer', { printer: 'Receipt', request_id: 'pay-2' }, { Origin: 'https://evil.example' });
      check('drawer opens for customer domain', d1.status === 200 && d1.json.ok === true);
      check('repeated request_id does not kick twice', d2.json.duplicate === true);
      check('unknown site cannot open drawer', d3.status === 403);
      check('admin API refuses other sites', (await req('POST', '/api/restart', {}, { Origin: 'https://evil.example', 'X-Agent-Admin': '1' })).status === 403);

      await sleep(800);
      const k1 = kitchen.jobs[0];
      const b1 = bar.jobs[0];
      check('80 mm ticket: 576 dots + cut', k1 && k1.width === 576 && k1.cuts === 1, k1 && `${k1.width}x${k1.height}, ${k1.bands} bands`);
      check('58 mm ticket: 384 dots', b1 && b1.width === 384, b1 && `${b1.width}x${b1.height}`);
      check('exactly one drawer kick', receipt.jobs.filter((j) => j.drawer > 0).length === 1);
      console.log(`sample: ${k1 && k1.file}`);
    }

    if (phase === 'health') {
      // No ticket is sent: the background check alone must find the unplugged printer (2 misses).
      let trusted;
      for (let i = 0; i < 40; i += 1) {
        trusted = await req('GET', '/printers/status', null, { Origin: 'https://cafe.solutionpos.co' });
        const dead = (trusted.json.printers || []).find((p) => p.printerName === 'Dead');
        if (dead && dead.state === 'offline') break;
        await sleep(500);
      }
      const by = Object.fromEntries((trusted.json.printers || []).map((p) => [p.printerName, p]));
      check('idle unplugged printer shows offline (no order sent)', by.Dead && by.Dead.state === 'offline', by.Dead && by.Dead.reason);
      check('connected printers show online', by.Kitchen && by.Kitchen.state === 'online' && by.Receipt.state === 'online');
      check('POS site gets details (connection, mode)', by.Kitchen && by.Kitchen.connection === 'network' && by.Kitchen.mode === 'escpos');
      const other = await req('GET', '/printers/status', null, { Origin: 'https://random.example' });
      const any = (other.json.printers || [])[0] || {};
      check('unknown sites get names + state only', any.state && any.reason === undefined && any.connection === undefined);
      const t = Date.now();
      const r = await req('POST', '/print', { printer: 'Dead', inv_no: 'X', data: kot(9) });
      check('order to known-offline printer fails instantly', r.status === 503 && Date.now() - t < 300, `${Date.now() - t} ms`);
    }

    if (phase === 'recovery') {
      const st = await req('GET', '/api/status', null, ADMIN);
      process.kill(st.json.renderer.pid, 'SIGKILL');
      await sleep(200);
      const r1 = await req('POST', '/print', { printer: 'Kitchen', inv_no: 'AFTER-RENDER-KILL', data: kot(7) });
      check('renderer killed -> ticket still prints', r1.status === 200 || r1.status === 202, `${r1.status} in ${r1.ms} ms`);
      const pid = await agentPid();
      const t = Date.now();
      process.kill(pid, 'SIGKILL');
      await waitFor(async () => (await agentPid()) !== pid, 15000, 'agent restart');
      check('agent killed -> supervisor restarts it', true, `back in ${Date.now() - t} ms`);
      await waitFor(async () => (await req('GET', '/api/status', null, ADMIN)).json.renderer.state === 'ready', 60000, 'renderer');
      const r2 = await req('POST', '/print', { printer: 'Receipt', inv_no: 'AFTER-CRASH', data: kot(8) });
      // 202 is the documented accepted/queued response during a cold render; confirm actual
      // completion rather than declaring a healthy restart broken (or accepting queued as printed).
      let completed = null;
      await waitFor(async () => {
        const state = (await req('GET', '/api/status', null, ADMIN)).json;
        completed = (state.recentJobs || []).find((j) => j.doc === 'AFTER-CRASH');
        return Boolean(completed);
      }, 45000, 'post-restart ticket completion');
      check('prints after agent restart', [200, 202].includes(r2.status) && completed.ok === true, `HTTP ${r2.status}, ${completed.reason || 'ok'}, ${completed.ms} ms`);
    }

    if (phase === 'freeze') {
      const pid = await agentPid();
      const t = Date.now();
      process.kill(pid, 'SIGSTOP');
      await waitFor(async () => (await agentPid()) !== pid, 60000, 'agent replaced after freeze');
      check('frozen agent detected and replaced', true, `back in ${Math.round((Date.now() - t) / 1000)} s`);
      try {
        process.kill(pid, 'SIGKILL');
      } catch (e) {
        /* already gone */
      }
    }
  } finally {
    sup.kill('SIGTERM');
    await sleep(3500);
    [kitchen, receipt, bar].forEach((p) => p.server.close());
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n[${phase}] ${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('SMOKE ERROR', error.message);
  process.exit(1);
});
