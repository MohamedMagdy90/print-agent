'use strict';
/**
 * Automatic updates. Runs as SYSTEM from the "Softwari Print Agent Updater" scheduled task (at
 * startup, at logon, every 6 hours, and on demand from the status page).
 *
 * Safety rules:
 *  - update.json must carry a valid Ed25519 signature from the release key embedded below, and the
 *    installer must match the signed size and SHA-256. Anything else is refused.
 *  - only strictly newer versions are installed (an old signed manifest cannot downgrade a PC)
 *  - downloads go to the install folder (admin-only), never to a folder users can write to
 *  - the new version is unpacked next to the current one (app-<version>) and switched atomically
 *  - if it does not answer within 90 s, the previous version is restored and that version skipped
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { IS_WIN, VERSION, isSea, argValue } = require('./env');
const { createLogger } = require('./log');
const config = require('./config');
const appdirs = require('./appdirs');

/** Public half of the Softwari release signing key (Ed25519, DER/SPKI, base64). */
const RELEASE_PUBLIC_KEY = 'MCowBQYDK2VwAyEA7Fo19hxPfTfPoLH/ZZpVj0sjoX+ATgvECttr+6wOsN4=';
const DEFAULT_MANIFEST = 'https://github.com/MohamedMagdy90/print-agent/releases/latest/download/update.json';
const EXE_NAME = IS_WIN ? 'SoftwariPrintAgent.exe' : 'SoftwariPrintAgent';
const HEALTH_TIMEOUT_MS = Number(process.env.SPA_UPDATE_HEALTH_MS) || 90000; // env: tests only
const QUIET_MS = Number(process.env.SPA_UPDATE_QUIET_MS) || 20000;

let log = null;

/* ---------------------------------------------------------------- helpers */

function cmpVersion(a, b) {
  const parse = (v) => {
    const [main, pre] = String(v || '0').split('-');
    return { nums: main.split('.').map((n) => Number(n) || 0), pre: pre || '' };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

function platformKey() {
  return IS_WIN ? `windows-${process.arch}` : `${process.platform}-${process.arch}`;
}

function installDir() {
  const explicit = argValue('install-dir', '');
  if (explicit) return path.resolve(explicit);
  return isSea() ? path.dirname(process.execPath) : null;
}

function publicKey() {
  // Test builds only: the scheduled task's environment cannot be changed by normal users.
  const b64 = process.env.SPA_UPDATE_TEST_PUBKEY || RELEASE_PUBLIC_KEY;
  if (!b64 || b64.startsWith('__')) throw new Error('no release public key in this build');
  return crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function stateFile(dir) {
  return path.join(dir, 'update-state.json');
}

function loadState(dir) {
  return Object.assign({ skip: {}, history: [] }, readJson(stateFile(dir), {}));
}

function saveState(dir, state) {
  state.history = (state.history || []).slice(-15);
  writeAtomic(stateFile(dir), JSON.stringify(state, null, 2));
}

function note(state, text) {
  state.lastResult = text;
  state.history = (state.history || []).concat([{ at: Date.now(), text }]);
  log.info(text);
}

function currentDirName(dir) {
  return appdirs.currentName(dir);
}

/** Libraries missing from the active copy ([] = healthy). A damaged copy is reinstalled. */
function damage(dir) {
  return appdirs.missingFiles(path.join(dir, currentDirName(dir)));
}

function installedVersion(dir) {
  return readJson(path.join(dir, currentDirName(dir), 'package.json'), {}).version || '0.0.0';
}

async function fetchBuffer(url, timeoutMs, maxBytes) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'SoftwariPrintAgent-Updater' } });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    const len = Number(r.headers.get('content-length') || 0);
    if (maxBytes && len > maxBytes) throw new Error(`file too large (${len} bytes)`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (maxBytes && buf.length > maxBytes) throw new Error(`file too large (${buf.length} bytes)`);
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

function local(method, port, urlPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: timeoutMs || 3000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(body);
        } catch (e) {
          json = null;
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

const supervisorStatus = () => local('GET', config.get().controlPort, '/', 3000);
const agentVersion = async () => {
  const r = await local('GET', config.get().port, '/me', 2500);
  return r && r.json && r.json.version ? r.json.version : null;
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function setGuiSubsystem(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, head.length, 0);
    const pe = head.readUInt32LE(0x3c);
    if (head.readUInt32LE(pe) !== 0x00004550) throw new Error('not a Windows executable');
    const b = Buffer.alloc(2);
    b.writeUInt16LE(2, 0);
    fs.writeSync(fd, b, 0, 2, pe + 24 + 68);
  } finally {
    fs.closeSync(fd);
  }
}

/** Wait until no ticket has been printing for 20 s (max 10 min), so an update never cuts a job. */
async function waitForQuietMoment() {
  const deadline = Date.now() + 10 * 60 * 1000;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const s = await supervisorStatus();
    if (!s || !s.json || !s.json.agentAlive) return 'no agent running';
    if (s.json.supervisor && s.json.supervisor.busy) quietSince = Date.now();
    if (Date.now() - quietSince >= QUIET_MS) return 'quiet';
    await sleep(2000);
  }
  return 'busy for 10 min, updating anyway';
}

/** Ask the running supervisor to restart itself on the new version. */
async function handover() {
  const r = await local('POST', config.get().controlPort, '/handover', 5000);
  return Boolean(r && r.status === 200);
}

async function waitForVersion(version, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await agentVersion()) === version) return true;
    await sleep(1000);
  }
  return false;
}

// Folders still in use are left alone (see appdirs.retire); never throws.
function cleanup(dir, keep) {
  appdirs.cleanup(dir, keep);
}

/**
 * Remove complete copies of versions that failed and were rolled back. Otherwise a later damaged
 * install (antivirus, cleanup tool) would start from the newest complete copy: the broken one.
 */
function removeFailedCopies(dir, state) {
  const cur = currentDirName(dir);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return;
  }
  for (const name of names) {
    if (name === cur || !appdirs.APP_DIR_RE.test(name)) continue;
    const version = appdirs.versionOf(path.join(dir, name));
    if (state.skip[version] && appdirs.retire(dir, name)) log.info(`removed ${name} (version ${version} failed before)`);
  }
}

const UNINSTALL_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SoftwariPrintAgent';
/** Keep "Apps & features" showing the version that really runs (the installer sets it only once). */
function syncAppsEntry(version) {
  if (!IS_WIN || !version) return;
  try {
    const opts = { windowsHide: true, encoding: 'utf8', timeout: 15000 };
    const q = spawnSync('reg.exe', ['query', UNINSTALL_KEY, '/v', 'DisplayVersion'], opts);
    if (q.status !== 0) return; // no entry: portable copy, or being uninstalled
    const shown = (/DisplayVersion\s+REG_SZ\s+(\S+)/.exec(q.stdout || '') || [])[1];
    if (shown === version) return;
    spawnSync('reg.exe', ['add', UNINSTALL_KEY, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', version, '/f'], opts);
    log.info(`Apps & features version ${shown || '?'} -> ${version}`);
  } catch (e) {
    /* cosmetic only */
  }
}

/**
 * Setup work of the version that runs now, on every updater run - also when automatic updates are
 * turned off. PCs installed by an older version keep that version's auto-start task (no
 * every-minute check before the next sign-in, so an agent closed in Task Manager stayed down) and
 * its web-link shortcuts: both are brought up to date. Recorded as housekeepingVersion, which the
 * agent waits for after an update (it asks for this run instead of waiting up to 6 hours).
 */
function housekeeping() {
  if (!IS_WIN || !isSea()) return;
  const dir = installDir();
  if (!dir) return;
  try {
    require('./win/autostart').ensure(dir, log);
  } catch (error) {
    log.warn('could not check the auto-start task:', error.message);
  }
  try {
    const state = loadState(dir);
    if (state.housekeepingVersion !== VERSION) {
      state.housekeepingVersion = VERSION;
      saveState(dir, state);
    }
  } catch (error) {
    log.warn('could not record the setup check:', error.message);
  }
}

/* --------------------------------------------------------------- install */

async function rollback(dir, state, reason) {
  const p = state.pending;
  log.error(`update to ${p.version} failed (${reason}); restoring ${p.previousVersion}`);
  writeAtomic(path.join(dir, 'current.txt'), p.previousDir);
  const exe = path.join(dir, EXE_NAME);
  if (p.previousExe && fs.existsSync(p.previousExe)) {
    try {
      fs.renameSync(exe, `${exe}.bad-${Date.now()}`);
      fs.renameSync(p.previousExe, exe);
    } catch (error) {
      log.error('could not restore the previous program file:', error.message);
    }
  }
  state.skip[p.version] = { at: Date.now(), reason };
  state.pending = null;
  note(state, `update to ${p.version} failed (${reason}); version ${p.previousVersion} restored`);
  saveState(dir, state);
  await handover();
  // The failed copy stays in use until the restored version has taken over.
  await waitForVersion(p.previousVersion, 60000);
  removeFailedCopies(dir, state);
}

async function finalize(dir, state) {
  const p = state.pending;
  state.pending = null;
  state.current = p.version;
  note(state, `updated ${p.previousVersion} -> ${p.version}`);
  saveState(dir, state);
  cleanup(dir, [p.dir || `app-${p.version}`].concat(p.repair ? [] : [p.previousDir]));
  syncAppsEntry(p.version);
}

/** A switch made while nobody was signed in is confirmed (or undone) on a later run. */
async function verifyPending(dir, state) {
  const p = state.pending;
  if (!p) return;
  const v = await agentVersion();
  if (v === p.version) return finalize(dir, state);
  const sup = await supervisorStatus();
  const age = Date.now() - p.appliedAt;
  if (sup && sup.json && age > 10 * 60 * 1000) return rollback(dir, state, 'new version never answered');
  log.info(`waiting to confirm ${p.version} (no signed-in user yet)`);
}

async function apply(dir, state, manifest, entry, repair) {
  const version = manifest.version;
  const updates = path.join(dir, 'updates');
  fs.mkdirSync(updates, { recursive: true });

  log.info(`downloading ${version} from ${entry.url}`);
  const bin = await fetchBuffer(entry.url, 10 * 60 * 1000, 400 * 1024 * 1024);
  if (bin.length !== Number(entry.size)) throw new Error(`size mismatch (${bin.length} != ${entry.size})`);
  const sha = crypto.createHash('sha256').update(bin).digest('hex');
  if (sha !== String(entry.sha256).toLowerCase()) throw new Error('checksum mismatch: download refused');
  const file = path.join(updates, `SoftwariPrintAgentSetup-${version}${IS_WIN ? '.exe' : ''}`);
  writeAtomic(file, bin);
  if (!IS_WIN) fs.chmodSync(file, 0o755);

  const stage = path.join(updates, `stage-${version}`);
  fs.rmSync(stage, { recursive: true, force: true });
  const r = spawnSync(file, [`--extract=${stage}`], { windowsHide: true, timeout: 180000, encoding: 'utf8' });
  const pkg = readJson(path.join(stage, 'app', 'package.json'), {});
  if (r.status !== 0 || pkg.version !== version) {
    throw new Error(`unpacking failed (${r.status}) ${String(r.stderr || '').trim().split('\n').pop()}`);
  }

  const quiet = await waitForQuietMoment();
  log.info(`installing ${version} (${quiet})`);

  // Always a fresh folder, verified complete: the copy in use is never touched.
  const name = appdirs.place(dir, path.join(stage, 'app'), version);
  try {
    fs.rmSync(stage, { recursive: true, force: true });
  } catch (e) {
    /* removed with updates/ next time */
  }

  // A running program file can be renamed on Windows: running processes keep the old one,
  // everything started from now on uses the new one.
  const exe = path.join(dir, EXE_NAME);
  const previousExe = fs.existsSync(exe) ? `${exe}.old-${Date.now()}` : null;
  const fresh = `${exe}.new`;
  fs.copyFileSync(file, fresh);
  if (IS_WIN) setGuiSubsystem(fresh);
  else fs.chmodSync(fresh, 0o755);
  if (previousExe) appdirs.renameRetry(exe, previousExe);
  appdirs.renameRetry(fresh, exe);

  state.pending = {
    version,
    dir: name,
    repair: Boolean(repair),
    previousVersion: installedVersion(dir),
    previousDir: currentDirName(dir),
    previousExe,
    appliedAt: Date.now(),
  };
  appdirs.setCurrent(dir, name);
  saveState(dir, state);

  if (!(await handover())) {
    log.info(`switched to ${version}; it starts with the next sign-in`);
    return;
  }
  // a repair keeps the same version number: give the old agent time to hand over first
  if (repair) await sleep(5000);
  if (await waitForVersion(version, HEALTH_TIMEOUT_MS)) await finalize(dir, state);
  else await rollback(dir, state, `did not answer within ${HEALTH_TIMEOUT_MS / 1000}s`);
}

/* ------------------------------------------------------------------- run */

async function check() {
  const dir = installDir();
  if (!dir) throw new Error('updater runs from an installed copy (or pass --install-dir=)');
  const state = loadState(dir);
  state.lastCheckAt = Date.now();
  state.lastError = null;

  await verifyPending(dir, state);
  if (state.pending) return saveState(dir, state);
  appdirs.tidy(dir); // damaged folders left by older versions (never the active one)
  removeFailedCopies(dir, state); // also heals PCs rolled back by older updaters
  syncAppsEntry(installedVersion(dir));

  const url = argValue('manifest-url', '') || DEFAULT_MANIFEST;
  const [manifestBytes, sigBytes] = await Promise.all([
    fetchBuffer(url, 30000, 256 * 1024),
    fetchBuffer(`${url}.sig`, 30000, 4096),
  ]);
  const signature = Buffer.from(sigBytes.toString('utf8').trim(), 'base64');
  if (!crypto.verify(null, manifestBytes, publicKey(), signature)) {
    throw new Error('update.json signature is NOT valid: update refused');
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.product !== 'softwari-print-agent') throw new Error('manifest is for another product');
  const entry = manifest.platforms && manifest.platforms[platformKey()];
  const current = installedVersion(dir);
  state.current = current;
  state.available = manifest.version;
  const missing = damage(dir);

  if (!entry) {
    note(state, `no ${platformKey()} build in ${manifest.version}`);
  } else if (missing.length && cmpVersion(manifest.version, current) >= 0 && !state.skip[manifest.version]) {
    // Damaged install (files removed by a failed reinstall, cleanup tool or antivirus): reinstall
    // a complete copy into a fresh folder, even when it is the same version.
    log.warn(`installation is damaged (missing ${missing.join(', ')}); repairing with ${manifest.version}`);
    saveState(dir, state);
    await apply(dir, state, manifest, entry, true);
    return;
  } else if (cmpVersion(manifest.version, current) <= 0) {
    state.lastResult = `up to date (${current})`;
    log.info(state.lastResult);
  } else if (state.skip[manifest.version]) {
    state.lastResult = `${manifest.version} skipped (failed before: ${state.skip[manifest.version].reason})`;
    log.warn(state.lastResult);
  } else {
    saveState(dir, state);
    await apply(dir, state, manifest, entry);
    return;
  }
  saveState(dir, state);
}

function run() {
  log = createLogger('updater', { echo: Boolean(process.stdout && process.stdout.isTTY) });
  housekeeping();

  if (VERSION.includes('-')) {
    log.info('manual-release channel: automatic stable-channel updates are disabled for this version');
    process.exit(0);
  }

  config.load(log);
  const cfg = config.get();
  if (cfg.updates && cfg.updates.enabled === false && !process.argv.includes('--force')) {
    log.info('automatic updates are turned off in config.json');
    process.exit(0);
  }
  check()
    .then(() => process.exit(0))
    .catch((error) => {
      log.error('update check failed:', error.message);
      try {
        const dir = installDir();
        if (dir) {
          const state = loadState(dir);
          state.lastCheckAt = Date.now();
          state.lastError = error.message;
          saveState(dir, state);
        }
      } catch (e) {
        /* ignore */
      }
      process.exit(1);
    });
}

module.exports = { run, cmpVersion, platformKey, damage, RELEASE_PUBLIC_KEY };
