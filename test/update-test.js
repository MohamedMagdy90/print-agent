'use strict';
/**
 * End-to-end test of automatic updates with real packaged builds (Linux single executables):
 *   A = 2.2.0 installed, B = 2.2.1 good update, C = 2.2.2 broken update (agent crashes at start)
 *
 *   SPA_BROWSER=... node test/update-test.js <A-binary> <B-binary> <C-binary>
 *
 * Checks: tampered manifest refused, checksum mismatch refused, good update installed and the
 * running agent switched without manual steps, broken update rolled back automatically and skipped.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const [A, B, C] = process.argv.slice(2);
const PORT = 12282;
const CONTROL = 12283;
const SRV = 12290;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-upd-'));
const inst = path.join(root, 'install');
const data = path.join(root, 'data');
const www = path.join(root, 'www');
const results = [];
const check = (name, ok, detail) => {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const env = Object.assign({}, process.env, {
  SPA_DATA_DIR: data,
  SPA_UPDATE_TEST_PUBKEY: PUB,
  SPA_UPDATE_QUIET_MS: '2000',
  SPA_UPDATE_HEALTH_MS: '25000',
});

function publish(version, binary, opts) {
  const o = opts || {};
  fs.rmSync(www, { recursive: true, force: true });
  fs.mkdirSync(www, { recursive: true });
  const bin = fs.readFileSync(binary);
  fs.writeFileSync(path.join(www, `agent-${version}`), bin);
  const manifest = {
    product: 'softwari-print-agent',
    version,
    platforms: {
      [`linux-${process.arch}`]: {
        url: `http://127.0.0.1:${SRV}/agent-${version}`,
        size: bin.length,
        sha256: o.badSha ? '0'.repeat(64) : crypto.createHash('sha256').update(bin).digest('hex'),
      },
    },
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  fs.writeFileSync(path.join(www, 'update.json'), o.tamper ? Buffer.from(JSON.stringify(Object.assign({}, manifest, { version: '9.9.9' }))) : bytes);
  fs.writeFileSync(path.join(www, 'update.json.sig'), crypto.sign(null, bytes, privateKey).toString('base64'));
}

// Async on purpose: the test's own download server must keep answering while the updater runs.
function runUpdater() {
  const exe = path.join(inst, 'SoftwariPrintAgent');
  return new Promise((resolve) => {
    const p = spawn(exe, ['--role=updater', `--manifest-url=http://127.0.0.1:${SRV}/update.json`], { env, stdio: 'ignore' });
    const t = setTimeout(() => p.kill('SIGKILL'), 150000);
    p.on('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

const state = () => JSON.parse(fs.readFileSync(path.join(inst, 'update-state.json'), 'utf8'));
async function me() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/me`);
    return (await r.json()).version;
  } catch (e) {
    return null;
  }
}

async function main() {
  // "Install" A the way the Windows installer lays it out: app-<version> + current.txt + program file.
  fs.mkdirSync(inst, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port: PORT, controlPort: CONTROL, render: { pages: 1 }, networkPrinters: [] }));
  spawnSync(A, [`--extract=${path.join(root, 'stage')}`], { env });
  fs.renameSync(path.join(root, 'stage', 'app'), path.join(inst, 'app-2.2.0'));
  fs.copyFileSync(A, path.join(inst, 'SoftwariPrintAgent'));
  fs.chmodSync(path.join(inst, 'SoftwariPrintAgent'), 0o755);
  fs.writeFileSync(path.join(inst, 'current.txt'), 'app-2.2.0');

  const server = http.createServer((req, res) => {
    const f = path.join(www, path.basename(req.url));
    if (!fs.existsSync(f)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const b = fs.readFileSync(f);
    res.writeHead(200, { 'Content-Length': b.length });
    res.end(b);
  });
  server.listen(SRV, '127.0.0.1');

  const sup = spawn(path.join(inst, 'SoftwariPrintAgent'), [], { env, stdio: 'ignore', detached: true });
  sup.unref();
  try {
    for (let i = 0; i < 60 && (await me()) !== '2.2.0'; i += 1) await sleep(500);
    check('installed 2.2.0 is running', (await me()) === '2.2.0');

    publish('2.2.1', B, { tamper: true });
    await runUpdater();
    check('tampered update.json is refused', /signature is NOT valid/.test(state().lastError || '') && (await me()) === '2.2.0', state().lastError);

    publish('2.2.1', B, { badSha: true });
    await runUpdater();
    check('download with wrong checksum is refused', /checksum mismatch/.test(state().lastError || '') && (await me()) === '2.2.0', state().lastError);

    publish('2.2.1', B);
    const t = Date.now();
    const code = await runUpdater();
    const v = await me();
    check('good update 2.2.1 installed, running agent switched by itself', code === 0 && v === '2.2.1', `${v} after ${Math.round((Date.now() - t) / 1000)} s; ${state().lastResult}`);
    check('pointer + program file updated', fs.readFileSync(path.join(inst, 'current.txt'), 'utf8') === 'app-2.2.1');

    await runUpdater();
    check('same version again -> "up to date"', /up to date/.test(state().lastResult || ''), state().lastResult);

    publish('2.2.2', C);
    const t2 = Date.now();
    await runUpdater();
    for (let i = 0; i < 40 && (await me()) !== '2.2.1'; i += 1) await sleep(500);
    const st = state();
    check('broken update 2.2.2 rolled back automatically', (await me()) === '2.2.1' && fs.readFileSync(path.join(inst, 'current.txt'), 'utf8') === 'app-2.2.1', `${st.lastResult} (${Math.round((Date.now() - t2) / 1000)} s)`);
    const left = fs.readdirSync(inst).filter((n) => n.startsWith('app-2.2.2'));
    check('the failed version is removed (a damaged install can never fall back to it)', left.length === 0, left.join(', ') || 'removed');
    await runUpdater();
    check('broken version is skipped next time', /skipped/.test(state().lastResult || ''), state().lastResult);
  } finally {
    try {
      const s = await (await fetch(`http://127.0.0.1:${CONTROL}/`)).json();
      process.kill(s.supervisor.pid, 'SIGTERM');
    } catch (e) {
      /* already gone */
    }
    server.close();
    await sleep(3500);
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n[update] ${results.length - failed}/${results.length} checks passed  (files: ${root})`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('UPDATE TEST ERROR', e);
  process.exit(1);
});
