'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DirectPrintClient, JobJournal, validateJob, normalizeServer } = require('../src/directPrint');
const SERVER = 'https://pos.example.com';
const { LaneManager } = require('../src/lanes');
const credentials = { device_id: 'device_12345678', device_token: 'test_device_token_12345678901234567890', room: '1staging-erp.softwari.com', label: 'Till 1' };
const log = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function job(id = 'ticket_12345678', patch = {}) {
  const now = Date.now();
  return { id, created_at: now, expires_at: now + 120000, payload: { printer: 'Kitchen', data: '<p>شاورما 2</p>', type: 'html', inv_no: 'KOT-1' }, ...patch };
}
function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-direct-test-'));
  const client = new DirectPrintClient({ dataDir: dir, log, submit: async () => ({ ok: true }), printers: async () => [{ printerName: 'Kitchen' }], ...options });
  t.after(async () => { client.stop(); await Promise.all(client.inflight.values()); fs.rmSync(dir, { recursive: true, force: true }); });
  return { client, dir };
}
async function until(check, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await sleep(10); }
  assert.fail('Timed out waiting for expected direct-print state');
}

test('unpaired agents make no outbound requests', (t) => {
  let calls = 0;
  const { client } = setup(t, { request: async () => { calls++; throw new Error('should not connect'); } });
  client.start();
  assert.equal(client.info().state, 'unpaired');
  assert.equal(calls, 0);
});

test('pairing uses pinned HTTPS origin; credentials stay private and out of status', async (t) => {
  const calls = [];
  const { client, dir } = setup(t, { request: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/pair')) return json(credentials);
    return json({ job: null });
  } });
  await assert.rejects(client.pair('123'), /8-digit/);
  await client.pair('12345678', SERVER);
  assert(calls.every((c) => c.url.startsWith(SERVER + '/api/v1/print-agent/')));
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(JSON.parse(calls[0].options.body).code, '12345678');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  await until(() => calls.some((c) => c.url.includes('/jobs/next')));
  assert.equal(calls.find((c) => c.url.includes('/jobs/next')).options.headers.Authorization, `Bearer ${credentials.device_token}`);
  assert.equal(JSON.stringify(client.info()).includes(credentials.device_token), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'direct-print-device.json')).mode & 0o777, 0o600);
  await assert.rejects(client.pair('12345678', SERVER), /Disconnect/);
});

test('duplicate job is printed once, including after a restart and lost acknowledgement', async (t) => {
  let printed = 0;
  const { client, dir } = setup(t, { submit: async () => { printed++; return { ok: true }; } });
  client.init();
  const ticket = job();
  const first = await client.receive(ticket, credentials);
  assert.equal(first.result.status, 'printed');
  await client.receive(ticket, credentials);
  const restored = new DirectPrintClient({ dataDir: dir, log, submit: async () => { printed++; return { ok: true }; } });
  restored.init();
  const duplicate = await restored.receive(ticket, credentials);
  assert.equal(duplicate.result.status, 'printed');
  assert.equal(duplicate.acknowledged, false);
  assert.equal(printed, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'direct-print-journal.json'), 'utf8').includes(ticket.payload.data), false);
});

test('server cannot reuse the same ID for changed content', async (t) => {
  const { client } = setup(t); client.init();
  const ticket = job();
  await client.receive(ticket, credentials);
  await assert.rejects(client.receive({ ...ticket, payload: { ...ticket.payload, data: 'changed' } }, credentials), /reused/);
});

test('crash after durable acceptance is uncertain, not automatically reprinted', async (t) => {
  let printed = 0;
  const { client, dir } = setup(t, { submit: async () => { printed++; return { ok: true }; } });
  const ticket = job();
  const journal = new JobJournal(path.join(dir, 'direct-print-journal.json'));
  journal.begin(credentials.device_id, ticket, validateJob(ticket).hash);
  client.init();
  const entry = await client.receive(ticket, credentials);
  assert.equal(entry.result.status, 'uncertain');
  assert.equal(entry.result.reason, 'agent_restarted');
  assert.equal(printed, 0);
});

test('expired ticket is recorded but never sent to printer', async (t) => {
  let printed = 0;
  const { client } = setup(t, { submit: async () => { printed++; return { ok: true }; } }); client.init();
  const entry = await client.receive(job(undefined, { created_at: Date.now() - 130000, expires_at: Date.now() - 10000 }), credentials);
  assert.equal(entry.result.status, 'expired'); assert.equal(printed, 0);
});

test('invalid IDs, long lifetimes, raw printer commands and oversized tickets are rejected', () => {
  for (const ticket of [job('../ticket'), job(123456789), job(undefined, { expires_at: Date.now() + 600000 }), job(undefined, { payload: { printer: 'Kitchen', type: 'raw', data: 'AAAA' } }), job(undefined, { payload: { printer: 'Kitchen', data: 'a'.repeat(1024 * 1024 + 1) } })]) {
    assert.throws(() => validateJob(ticket));
  }
});

test('queued is never mistaken for final printer success', async (t) => {
  const { client } = setup(t, { submit: async () => ({ ok: true, queued: true }) }); client.init();
  assert.equal((await client.receive(job(), credentials)).result.status, 'uncertain');
});

test('printer timeout is uncertain; known missing printer is failed', async (t) => {
  const { client } = setup(t, { submit: async (p) => ({ ok: false, reason: p.printer === 'Timeout' ? 'spool_timeout' : 'not_found' }) }); client.init();
  const a = job('ticket_timeout1'); a.payload.printer = 'Timeout';
  assert.equal((await client.receive(a, credentials)).result.status, 'uncertain');
  assert.equal((await client.receive(job('ticket_missing1'), credentials)).result.status, 'failed');
});

test('a failed disk write stops the ticket before printer execution', async (t) => {
  let printed = 0;
  const { client, dir } = setup(t, { submit: async () => { printed++; return { ok: true }; } }); client.init();
  fs.mkdirSync(path.join(dir, 'direct-print-journal.json.tmp'));
  await assert.rejects(client.receive(job(), credentials)); assert.equal(printed, 0);
});

test('corrupt journal blocks startup rather than losing deduplication history', (t) => {
  const { client, dir } = setup(t);
  fs.writeFileSync(path.join(dir, 'direct-print-device.json'), JSON.stringify(credentials));
  fs.writeFileSync(path.join(dir, 'direct-print-journal.json'), '{bad');
  client.start(); assert.equal(client.info().state, 'blocked');
});

test('result acknowledgement retries after server failure without a second print', async (t) => {
  let prints = 0, acks = 0, polls = 0;
  const ticket = job();
  const { client } = setup(t, { retryMs: 10, submit: async () => { prints++; return { ok: true }; }, request: async (url) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.includes('/result')) { acks++; return acks === 1 ? json({}, 503) : json({ ok: true }); }
    if (url.endsWith('/inventory')) return json({ ok: true });
    polls++; return json({ job: polls === 1 ? ticket : null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => acks >= 2 && client.info().pendingResults === 0);
  assert.equal(prints, 1);
});

test('revoked credentials stop polling and do not leak tokens in errors', async (t) => {
  const { client } = setup(t, { request: async (url) => url.endsWith('/pair') ? json(credentials) : json({}, 401) });
  await client.pair('12345678', SERVER); await until(() => client.info().state === 'revoked');
  assert.equal(client.running, false);
  assert.equal(client.info().error.includes(credentials.device_token), false);
});

test('disconnection removes credentials and prevents automatic pairing on restart', async (t) => {
  const { client, dir } = setup(t, { request: async (url) => url.endsWith('/pair') ? json(credentials) : json({ job: null }) });
  await client.pair('12345678', SERVER); client.disconnect();
  assert.equal(fs.existsSync(path.join(dir, 'direct-print-device.json')), false);
  assert.equal(client.info().paired, false);
  client.start(); assert.equal(client.info().state, 'unpaired');
});

test('independent printers continue while another ticket is slow; concurrency stays bounded', async (t) => {
  let release; const slow = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const queue = [job('ticket_slow0001'), job('ticket_fast0001')];
  let fast = false;
  const { client } = setup(t, { submit: async (p) => { if (p.inv_no === 'slow') await slow; else fast = true; return { ok: true }; }, request: async (url) => url.endsWith('/pair') ? json(credentials) : url.includes('/result') ? json({ ok: true }) : json({ job: queue.shift() || null }) });
  queue[0].payload.inv_no = 'slow';
  await client.pair('12345678', SERVER); await until(() => fast);
  assert(client.inflight.size <= 32); release();
});

test('server expiration is enforced again at the front of the printer queue', async () => {
  let executed = 0;
  const lanes = new LaneManager({ log, maxQueue: () => 60, jobTtlMs: () => 120000, drawerTtlMs: () => 30000, probe: async () => ({ ok: true }), execute: async () => { executed++; }, onResult() {} });
  const result = await lanes.lane('Kitchen').submit({ id: 1, kind: 'text', expiresAt: Date.now() - 1 });
  assert.equal(result.reason, 'expired'); assert.equal(executed, 0);
});

test('32-job concurrency cap is enforced even with a backlog (older one-job server)', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = Array.from({ length: 40 }, (_, i) => job(`ticket_burst_${i}`));
  let started = 0;
  const { client } = setup(t, { submit: async () => { started++; await gate; return { ok: true }; }, request: async (url) => url.endsWith('/pair') ? json(credentials) : url.includes('/result') ? json({ ok: true }) : json({ job: queue.shift() || null }) });
  try {
    await client.pair('12345678', SERVER); await until(() => started === 32);
    await sleep(50); assert.equal(started, 32); assert.equal(client.inflight.size, 32);
  } finally { release(); }
});

test('batch fetch: a rush of tickets arrives in a few polls, never more than asked for', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = Array.from({ length: 50 }, (_, i) => job(`ticket_batch_${String(i).padStart(2, '0')}`));
  let polls = 0;
  let started = 0;
  const asked = [];
  const { client } = setup(t, { submit: async () => { started++; await gate; return { ok: true }; }, request: async (url) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) return json({ ok: true });
    if (url.includes('/result')) return json({ ok: true });
    polls++;
    const max = Number(new URL(url).searchParams.get('max'));
    asked.push(max);
    const jobs = queue.splice(0, max);
    return json({ job: jobs[0] || null, jobs });
  } });
  try {
    await client.pair('12345678', SERVER);
    await until(() => started === 32);
    await sleep(50);
    assert.equal(started, 32, 'stops at the in-flight cap');
    assert(polls <= 5, `took ${polls} polls`);
    assert(asked.every((m) => m >= 1 && m <= 10), `asked ${asked}`);
  } finally { release(); }
  await until(() => started === 50);
});

test('printer list goes to POST /inventory in full (no 50 limit) and only again when it changes', async (t) => {
  let list = Array.from({ length: 120 }, (_, i) => ({ printerName: `Station ${i}` }));
  const posts = [];
  const nexts = [];
  const { client } = setup(t, { printers: async () => list, request: async (url, options) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) { posts.push(JSON.parse(options.body).printers); return json({ ok: true }); }
    nexts.push(url);
    await sleep(20);
    return json({ job: null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => nexts.length >= 3);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].length, 120);
  assert(nexts.every((u) => !u.includes('printers=')), 'list not repeated on every poll');
  list = list.concat([{ printerName: 'New Bar' }]);
  client.inventory.at = 0; // pretend 30 s passed
  await until(() => posts.length === 2);
  assert.equal(posts[1].length, 121);
});

test('older server without /inventory gets the list on each poll (first 50)', async (t) => {
  const list = Array.from({ length: 70 }, (_, i) => ({ printerName: `P${i}` }));
  const nexts = [];
  const { client } = setup(t, { printers: async () => list, request: async (url) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) return new Response('Not found', { status: 404 });
    nexts.push(url);
    await sleep(20);
    return json({ job: null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => nexts.length >= 2);
  const sent = JSON.parse(new URL(nexts[1]).searchParams.get('printers'));
  assert.equal(sent.length, 50);
  assert.equal(client.info().state, 'online');
});

test('a failing printer-list upload never stops ticket polling', async (t) => {
  const nexts = [];
  const { client } = setup(t, { request: async (url) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) return json({ ok: false }, 503);
    nexts.push(url);
    await sleep(20);
    return json({ job: null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => nexts.length >= 2);
  assert.equal(client.info().state, 'online');
});

test('renewed device key is saved before use; the old key is never used again after that', async (t) => {
  const renewed = 'renewed_device_token_abcdefghijklmnopqrstuvwxyz';
  const auth = [];
  let polls = 0;
  const { client, dir } = setup(t, { request: async (url, options) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) return json({ ok: true });
    auth.push(options.headers.Authorization);
    polls++;
    await sleep(10);
    return json(polls === 2 ? { job: null, renew_token: renewed } : polls === 3 ? { job: null, renew_token: 'bad token!' } : { job: null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => polls >= 5);
  assert.equal(auth[0], `Bearer ${credentials.device_token}`);
  assert.equal(auth[1], `Bearer ${credentials.device_token}`);
  assert(auth.slice(2).every((a) => a === `Bearer ${renewed}`), 'switched after renewal; invalid key ignored');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'direct-print-device.json'), 'utf8')).device_token, renewed);
  assert(client.info().keyRenewedAt > 0);
  assert.equal(JSON.stringify(client.info()).includes(renewed), false);
});

test('renewed key that cannot be saved is not used (old key keeps working)', async (t) => {
  const renewed = 'renewed_device_token_abcdefghijklmnopqrstuvwxyz';
  const auth = [];
  let polls = 0;
  const { client, dir } = setup(t, { request: async (url, options) => {
    if (url.endsWith('/pair')) return json(credentials);
    if (url.endsWith('/inventory')) return json({ ok: true });
    auth.push(options.headers.Authorization);
    polls++;
    if (polls === 1) fs.mkdirSync(path.join(dir, 'direct-print-device.json.tmp')); // next save fails
    await sleep(10);
    return json(polls === 1 ? { job: null, renew_token: renewed } : { job: null });
  } });
  await client.pair('12345678', SERVER);
  await until(() => polls >= 3);
  assert(auth.every((a) => a === `Bearer ${credentials.device_token}`));
  assert.equal(client.info().state, 'online');
});

test('saved pairing resumes after restart without a cashier session', async (t) => {
  let polls = 0;
  const { client, dir } = setup(t, { request: async (url, options) => {
    assert(url.includes('/jobs/next')); assert.equal(options.headers.Authorization, `Bearer ${credentials.device_token}`);
    polls++; return json({ job: null });
  } });
  fs.writeFileSync(path.join(dir, 'direct-print-device.json'), JSON.stringify(credentials));
  client.start(); await until(() => polls > 0);
  assert.equal(client.info().paired, true);
});

test('real TCP output via independent queues receives a remote ticket once without a POS tab', async (t) => {
  const net = require('node:net');
  const { sendTcp } = require('../src/transport/tcp');
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => { if (chunks.length) received.push(Buffer.concat(chunks).toString()); });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const lanes = new LaneManager({ log, maxQueue: () => 60, jobTtlMs: () => 120000, drawerTtlMs: () => 30000, onResult() {}, probe: async () => ({ ok: true }), execute: (j) => sendTcp({ host: '127.0.0.1', port: server.address().port, data: Buffer.from(j.text) }) });
  const { client } = setup(t, { submit: (p, ctx) => lanes.lane(p.printer).submit({ id: p.inv_no, kind: 'text', text: p.data, expiresAt: ctx.expiresAt }) });
  client.init(); const ticket = job();
  ticket.payload.type = 'text'; ticket.payload.data = 'KOT 10: 2 shawarma';
  assert.equal((await client.receive(ticket, credentials)).result.status, 'printed');
  await client.receive(ticket, credentials);
  await until(() => received.length === 1);
  assert.deepEqual(received, ['KOT 10: 2 shawarma']);
});

test('pairing HTTP endpoint rejects cross-origin and rebinding requests, accepts local admin', async (t) => {
  const cfg = require('../src/config').get();
  const oldPort = cfg.port;
  let changes = 0;
  const { createHttpServer } = require('../src/http');
  const app = { log, admin: async () => { changes++; return {}; } };
  const server = createHttpServer(app).makeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cfg.port = server.address().port;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); cfg.port = oldPort; });
  const post = (headers) => new Promise((resolve, reject) => {
    // fetch normalizes Host; use raw HTTP to actually send the rebinding hostname under test.
    const request = require('node:http').request({ hostname: '127.0.0.1', port: cfg.port, path: '/api/direct-pair', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode }));
    });
    request.on('error', reject);
    request.end('{}');
  });
  assert.equal((await post({ 'X-Agent-Admin': '1', Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post({ 'X-Agent-Admin': '1', Host: `rebind.example:${cfg.port}` })).status, 403);
  assert.equal((await post({})).status, 403);
  assert.equal(changes, 0);
  assert.equal((await post({ 'X-Agent-Admin': '1' })).status, 200);
  assert.equal(changes, 1);
});

test('server address accepts HTTPS deployments and rejects insecure or credential-bearing URLs', () => {
  assert.equal(normalizeServer('https://migrated-pos.example.com/'), 'https://migrated-pos.example.com');
  assert.equal(normalizeServer('https://pos.example.com:8443'), 'https://pos.example.com:8443');
  for (const value of ['', 'http://pos.example.com', 'https://name:pass@pos.example.com', 'https://pos.example.com/path', 'https://pos.example.com/?token=x', 'https://pos.example.com/#x']) assert.throws(() => normalizeServer(value));
});

test('chosen deployment is saved and reused after restart without sending credentials elsewhere', async (t) => {
  const origin = 'https://migrated-pos.example.com';
  const requests = [];
  const request = async (url, options) => { requests.push({ url, options }); return url.endsWith('/pair') ? json(credentials) : json({ job: null }); };
  const { client, dir } = setup(t, { request });
  await client.pair('12345678', origin);
  client.stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'direct-print-device.json'), 'utf8')).server, origin);
  const restored = new DirectPrintClient({ dataDir: dir, log, printers: async () => [], request });
  t.after(() => restored.stop());
  restored.start();
  await until(() => requests.some((r) => r.url.includes('/jobs/next')));
  assert.equal(restored.info().server, origin);
  assert(requests.every((r) => r.url.startsWith(origin + '/')));
  await assert.rejects(restored.pair('12345678', 'https://other.example.com'), /Disconnect/);
  const before = requests.length;
  await assert.rejects(restored.call('/jobs/next', { credentials: { ...credentials, server: 'https://other.example.com' } }));
  assert.equal(requests.length, before);
});

test('invalid server address never sends a pairing code', async (t) => {
  let calls = 0;
  const { client } = setup(t, { request: async () => { calls++; return json(credentials); } });
  await assert.rejects(client.pair('12345678', 'http://insecure.example.com'));
  assert.equal(calls, 0);
});

test('legacy device pairing retains its previous server when upgraded', async (t) => {
  const urls = [];
  const { client, dir } = setup(t, { request: async (url) => { urls.push(url); return json({ job: null }); } });
  fs.writeFileSync(path.join(dir, 'direct-print-device.json'), JSON.stringify(credentials));
  client.start();
  await until(() => urls.length > 0);
  assert(urls.every((url) => url.startsWith('https://staging-pos.softwari.com/')));
});
