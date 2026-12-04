'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { launchRenderer, sweepOldProfiles } = require('../src/render/launch');

function fixture(t) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-launch-test-'));
  t.after(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      /* Windows: a closing browser may still hold a profile file; a temp folder may stay */
    }
  });
  const lines = [], launches = [], children = [];
  const log = { info: (s) => lines.push(s), warn: (s) => lines.push(s) };
  function spawnBrowser(exe, args) {
    const child = new EventEmitter(); child.pid = 100 + children.length; child.exitCode = null; child.stderr = new PassThrough();
    children.push(child); launches.push({ exe, args });
    return child;
  }
  function stopProcess(pid) {
    const child = children.find((c) => c.pid === pid);
    if (child && child.exitCode == null) { child.exitCode = 1; child.emit('exit', 1, null); }
  }
  function browser() {
    const b = new EventEmitter();
    b.version = async () => 'HeadlessChrome/test';
    b.close = async () => b.emit('disconnected');
    b.process = () => null;
    return b;
  }
  return { tempDir, lines, launches, children, log, spawnBrowser, stopProcess, browser };
}
const endpoint = 'DevTools listening on ws://127.0.0.1:43210/devtools/browser/test-id\n';
const defaults = (o) => [...o.args, '--headless=new', `--user-data-dir=${o.userDataDir}`];

test('Windows starts on loopback WebSocket with a private TEMP profile and sandbox unchanged', async (t) => {
  const f = fixture(t), b = f.browser();
  const puppeteer = { defaultArgs: defaults, connect: async (o) => { assert.match(o.browserWSEndpoint, /^ws:\/\/127\.0\.0\.1:/); return b; } };
  const result = await launchRenderer({ ...f, puppeteer, executables: ['edge.exe'], args: [], windows: true, spawnBrowser: (...args) => { const c = f.spawnBrowser(...args); setImmediate(() => c.stderr.write(endpoint)); return c; } });
  assert.equal(result.transport, 'websocket');
  assert(f.launches[0].args.includes('--remote-debugging-address=127.0.0.1'));
  assert(f.launches[0].args.includes('--remote-debugging-port=0'));
  assert(!f.launches[0].args.includes('--no-sandbox'));
  assert(f.lines.some((s) => s.includes('HeadlessChrome/test')));
  b.emit('disconnected');
  assert.equal(f.children[0].exitCode, 1);
  assert.equal(fs.readdirSync(f.tempDir).length, 0);
});

test('closed browser and pipe failure fall back to another installed browser', async (t) => {
  const f = fixture(t), b = f.browser();
  const puppeteer = { defaultArgs: defaults, launch: async () => { throw new Error('Target.setDiscoverTargets: Target closed'); }, connect: async () => b };
  const result = await launchRenderer({ ...f, puppeteer, executables: ['edge.exe', 'chrome.exe'], args: [], windows: true, spawnBrowser: (exe, args) => {
    const c = f.spawnBrowser(exe, args);
    setImmediate(() => {
      if (exe === 'edge.exe') { c.stderr.write('ERROR: browser is disabled by policy\n'); c.exitCode = 42; c.emit('exit', 42, null); }
      else c.stderr.write(endpoint);
    });
    return c;
  } });
  assert.equal(result.executablePath, 'chrome.exe');
  assert(f.lines.some((s) => s.includes('code=42')));
  assert(f.lines.some((s) => s.includes('disabled by policy')));
  assert.equal(new Set(f.lines.filter((s) => s.startsWith('browser startup:')).map((s) => s.split('profile=')[1])).size, 3);
  b.emit('disconnected');
});

test('failed WebSocket handshake can fall back to pipe with another private profile', async (t) => {
  const f = fixture(t), b = f.browser();
  let pipeOptions;
  const puppeteer = { defaultArgs: defaults, connect: async () => { throw new Error('Target closed'); }, launch: async (options) => { pipeOptions = options; return b; } };
  const result = await launchRenderer({ ...f, puppeteer, executables: ['edge.exe'], args: [], windows: true, spawnBrowser: (...args) => { const c = f.spawnBrowser(...args); setImmediate(() => c.stderr.write(endpoint)); return c; } });
  assert.equal(result.transport, 'pipe'); assert.equal(pipeOptions.dumpio, true);
  assert.equal(pipeOptions.pipe, true); assert.equal(pipeOptions.args.includes('--no-sandbox'), false);
  assert.equal(f.children[0].exitCode, 1);
  b.emit('disconnected');
});

test('all failures give actionable startup diagnostics and remove only owned profiles', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.tempDir, 'someone-elses-profile'));
  const puppeteer = { defaultArgs: defaults, connect: async () => { throw new Error('connection failed'); }, launch: async () => { throw new Error('Browser blocked by policy'); } };
  await assert.rejects(launchRenderer({ ...f, puppeteer, executables: ['edge.exe'], args: [], windows: true, spawnBrowser: (...args) => { const c = f.spawnBrowser(...args); setImmediate(() => { c.stderr.write('Browser startup denied\n'); c.exitCode = 5; c.emit('exit', 5, null); }); return c; } }), /startup denied.*policy/);
  assert.deepEqual(fs.readdirSync(f.tempDir), ['someone-elses-profile']);
});

test('startup deadline kills a stuck browser and does not wait indefinitely for a handshake', async (t) => {
  const f = fixture(t);
  const puppeteer = { defaultArgs: defaults, connect: () => new Promise(() => {}), launch: () => new Promise(() => {}) };
  const started = Date.now();
  await assert.rejects(launchRenderer({ ...f, puppeteer, executables: ['edge.exe'], args: [], windows: true, totalMs: 1100, attemptMs: 1100 }), /timed out/);
  assert(Date.now() - started < 2500); assert.equal(f.children[0].exitCode, 1);
});

test('no installed browsers gives a clear requirement instead of a protocol error', async (t) => {
  const f = fixture(t);
  await assert.rejects(launchRenderer({ ...f, puppeteer: {}, executables: [], args: [] }), /install Microsoft Edge or Google Chrome/);
});

test('real headless browser starts through the Windows-style loopback path and renders receipt content', { skip: !process.env.SPA_BROWSER }, async (t) => {
  const f = fixture(t);
  const puppeteer = require('puppeteer-core');
  const result = await launchRenderer({ puppeteer, executables: [process.env.SPA_BROWSER], windows: true, log: f.log, tempDir: f.tempDir,
    args: process.platform !== 'win32' && process.env.SPA_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
  });
  try {
    assert.equal(result.transport, 'websocket');
    assert(/Chrome|Edg/.test(result.version), result.version); // Edge reports "HeadlessEdg/..."
    const page = await result.browser.newPage();
    await page.setViewport({ width: 288, height: 500 });
    await page.setContent('<html><body><h1>Receipt 12</h1><p dir="rtl">اختبار الطباعة</p></body></html>');
    const png = await page.screenshot({ type: 'png' });
    assert(png.length > 1000);
    assert.equal(await page.$eval('h1', (el) => el.textContent), 'Receipt 12');
  } finally { await result.browser.close(); }
});

test('leftover renderer profiles are swept; fresh ones and other folders stay', (t) => {
  const f = fixture(t);
  const mk = (name, ageMs) => {
    const dir = path.join(f.tempDir, name);
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), '{}');
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, when, when);
    return dir;
  };
  const old1 = mk('softwari-renderer-aB3dE5', 3600000);
  const old2 = mk('softwari-renderer-zZ9yY8.old', 3600000);
  const fresh = mk('softwari-renderer-Q1w2E3', 1000);
  const other = mk('someone-elses-profile', 3600000);
  assert.equal(sweepOldProfiles(f.tempDir, null), 2);
  assert(!fs.existsSync(old1) && !fs.existsSync(old2));
  assert(fs.existsSync(fresh) && fs.existsSync(other));
});
