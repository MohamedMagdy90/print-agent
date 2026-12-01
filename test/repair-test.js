'use strict';
/**
 * Damaged-install test (packaged builds, NO NODE_PATH - the agent must find its own libraries).
 *
 *   node test/repair-test.js <2.2.0 binary> <2.2.3 binary>
 *
 *  1. The field case: 2.2.0 installed, its node_modules gone -> the 2.2.0 updater installs 2.2.2
 *     into a fresh folder, the agent switches by itself and its renderer works again.
 *  2. 2.2.3 damaged the same way -> the agent reports it; the updater repairs it with the SAME
 *     version into a fresh folder (the damaged one is never written to).
 *  3. Startup fallback: current.txt points to a damaged copy while a complete one exists -> the
 *     program starts from the complete one.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const [OLD, NEW] = process.argv.slice(2);
const PORT = 12382;
const CONTROL = 12383;
const SRV = 12390;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-repair-'));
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
const env = Object.assign({}, process.env, {
  SPA_DATA_DIR: data,
  SPA_UPDATE_TEST_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  SPA_UPDATE_QUIET_MS: '2000',
  SPA_UPDATE_HEALTH_MS: '40000',
});
delete env.NODE_PATH;
const exePath = path.join(inst, 'SoftwariPrintAgent');

function publish(version, binary) {
  fs.rmSync(www, { recursive: true, force: true });
  fs.mkdirSync(www, { recursive: true });
  const bin = fs.readFileSync(binary);
  fs.writeFileSync(path.join(www, `agent-${version}`), bin);
  const bytes = Buffer.from(JSON.stringify({
    product: 'softwari-print-agent',
    version,
    platforms: { [`linux-${process.arch}`]: { url: `http://127.0.0.1:${SRV}/agent-${version}`, size: bin.length, sha256: crypto.createHash('sha256').update(bin).digest('hex') } },
  }));
  fs.writeFileSync(path.join(www, 'update.json'), bytes);
  fs.writeFileSync(path.join(www, 'update.json.sig'), crypto.sign(null, bytes, privateKey).toString('base64'));
}
function runUpdater() {
  return new Promise((resolve) => {
    const p = spawn(exePath, ['--role=updater', `--manifest-url=http://127.0.0.1:${SRV}/update.json`], { env, stdio: 'ignore' });
    const t = setTimeout(() => p.kill('SIGKILL'), 200000);
    p.on('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}
async function status() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { 'X-Agent-Admin': '1' } });
    return await r.json();
  } catch (e) {
    return null;
  }
}
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(700);
  }
  return null;
}
const appFolders = () => fs.readdirSync(inst).filter((n) => /^app/.test(n)).sort();
const current = () => fs.readFileSync(path.join(inst, 'current.txt'), 'utf8').trim();
const startSupervisor = () => spawn(exePath, [], { env, stdio: 'ignore', detached: true }).unref();
const stopAll = () => spawnSync('pkill', ['-f', root]);

async function main() {
  fs.mkdirSync(inst, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ port: PORT, controlPort: CONTROL, browserPath: process.env.SPA_BROWSER, render: { pages: 1 }, networkPrinters: [] }));
  const server = http.createServer((req, res) => {
    const f = path.join(www, path.basename(req.url));
    if (!fs.existsSync(f)) {
      res.writeHead(404);
      return res.end();
    }
    const b = fs.readFileSync(f);
    res.writeHead(200, { 'Content-Length': b.length });
    res.end(b);
  });
  server.listen(SRV, '127.0.0.1');
  try {
    // ---- 1. the field case: 2.2.0 with node_modules gone
    spawnSync(OLD, [`--extract=${path.join(root, 'stage')}`], { env });
    fs.renameSync(path.join(root, 'stage', 'app'), path.join(inst, 'app-2.2.0'));
    fs.copyFileSync(OLD, exePath);
    fs.chmodSync(exePath, 0o755);
    fs.writeFileSync(path.join(inst, 'current.txt'), 'app-2.2.0');
    fs.rmSync(path.join(inst, 'app-2.2.0', 'node_modules'), { recursive: true, force: true });
    startSupervisor();
    const s0 = await waitFor(async () => { const s = await status(); return s && s.logs.some((l) => /Cannot find module 'pngjs'/.test(l.text)) ? s : null; }, 40000);
    check('reproduced: 2.2.0 without node_modules -> "Cannot find module pngjs"', Boolean(s0));

    publish('2.2.3', NEW);
    const code1 = await runUpdater();
    const s1 = await waitFor(async () => { const s = await status(); return s && s.agent.version === '2.2.3' && s.renderer.state === 'ready' ? s : null; }, 60000);
    check('2.2.0 updater installs 2.2.3 and the agent switches by itself', code1 === 0 && s1, `exit ${code1}, folders: ${appFolders().join(', ')}`);
    check('renderer works again (libraries found)', s1 && s1.renderer.state === 'ready');
    check('2.2.3 reports a complete installation', s1 && s1.install && s1.install.missing.length === 0, s1 && JSON.stringify(s1.install));
    await sleep(1500);
    await runUpdater(); // routine check from 2.2.2: up to date, tidies damaged leftovers
    check('damaged 2.2.0 folder removed by the next routine check', !appFolders().includes('app-2.2.0'), appFolders().join(', '));

    // ---- 2. same-version repair: 2.2.3 loses its node_modules
    const cur2 = current();
    fs.rmSync(path.join(inst, cur2, 'node_modules'), { recursive: true, force: true });
    spawnSync('pkill', ['-f', `${root}.*--role=agent`]); // supervisor restarts the agent from the damaged copy
    const s2 = await waitFor(async () => { const s = await status(); return s && s.install && s.install.missing.length ? s : null; }, 30000);
    check('damaged 2.2.3 is detected and reported by the agent', s2 && s2.logs.some((l) => /installation is damaged/.test(l.text)), s2 && s2.install.missing.join(', '));
    publish('2.2.3', NEW);
    const code2 = await runUpdater();
    const s3 = await waitFor(async () => { const s = await status(); return s && s.install && s.install.missing.length === 0 && s.renderer.state === 'ready' ? s : null; }, 60000);
    check('same-version repair installs a fresh complete copy', code2 === 0 && s3 && current() !== cur2, `${cur2} -> ${current()}, exit ${code2}`);
    check('repaired agent prints again (renderer ready)', s3 && s3.renderer.state === 'ready');

    // ---- 3. startup fallback: pointer at a damaged copy, a complete copy exists
    stopAll();
    await waitFor(async () => !(await status()) && !(await fetch(`http://127.0.0.1:${CONTROL}/`).then(() => true, () => false)), 15000);
    await sleep(1500);
    const good = current();
    fs.cpSync(path.join(inst, good), path.join(inst, 'app-2.2.3-damaged'), { recursive: true });
    fs.rmSync(path.join(inst, 'app-2.2.3-damaged', 'node_modules'), { recursive: true, force: true });
    fs.writeFileSync(path.join(inst, 'current.txt'), 'app-2.2.3-damaged');
    startSupervisor();
    const s4 = await waitFor(async () => { const s = await status(); return s && s.renderer.state === 'ready' ? s : null; }, 60000);
    const last = s4 || (await status());
    check('startup skips a damaged copy and runs the complete one', s4 && s4.install.dir.endsWith(good) && s4.install.missing.length === 0,
      last ? `${last.install && last.install.dir} renderer=${last.renderer.state} ${last.renderer.lastError || ''}` : 'agent not answering');
  } finally {
    stopAll();
    server.close();
    await sleep(500);
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(results.every(Boolean) ? `all ${results.length} checks passed` : 'SOME CHECKS FAILED');
  process.exit(results.every(Boolean) ? 0 : 1);
}
main().catch((e) => {
  console.error('ERROR', e);
  stopAll();
  process.exit(1);
});
