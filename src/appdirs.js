'use strict';
/**
 * Version folders of an installed agent (shared by the installer and the updater).
 *
 *   C:\Program Files\Softwari Print Agent\
 *     SoftwariPrintAgent.exe
 *     current.txt          -> name of the active folder, e.g. "app-2.2.2"
 *     app-2.2.2\           (src + node_modules)
 *
 * Rules that keep a PC from ever running a half-deleted copy:
 *  - a folder in use is NEVER deleted or overwritten in place. Reinstalling the same version goes
 *    into a fresh folder (app-2.2.2-<suffix>) and current.txt is switched only after the new folder
 *    is verified complete.
 *  - old folders are first renamed to trash-* (Windows refuses that while a file inside is still in
 *    use, so a folder that is busy is simply left alone) and only then deleted.
 * Uses only node: built-ins, so it works even when the libraries of an install are missing.
 */
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR_RE = /^app(-[\w.-]+)?$/;
const POINTER = 'current.txt';
/** Libraries every role needs (spooler: koffi, renderer: pngjs + puppeteer-core). */
const REQUIRED_PACKAGES = ['koffi', 'pngjs', 'puppeteer-core'];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * fs.renameSync with retries. Right after many files are written, Windows Defender (or another
 * scanner/indexer) briefly holds them open and Windows refuses to move the folder (EPERM/EBUSY).
 * Waits up to ~15 s in total.
 */
function renameRetry(from, to, attempts) {
  const max = attempts || 12;
  for (let i = 1; ; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (i >= max || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      sleepSync(Math.min(250 * i, 2000));
    }
  }
}

function koffiNativeDir() {
  const plat = process.platform === 'win32' ? 'win32' : process.platform;
  return `${plat}_${process.arch}`;
}

/** What is missing from an app folder ([] = complete). */
function missingFiles(appDir) {
  const missing = [];
  const has = (rel) => fs.existsSync(path.join(appDir, rel));
  if (!has('package.json')) missing.push('package.json');
  if (!has(path.join('src', 'main.js'))) missing.push('src/main.js');
  for (const pkg of REQUIRED_PACKAGES) {
    const base = path.join('node_modules', pkg);
    let main = 'index.js';
    try {
      main = JSON.parse(fs.readFileSync(path.join(appDir, base, 'package.json'), 'utf8')).main || 'index.js';
    } catch (e) {
      missing.push(pkg);
      continue;
    }
    const entry = path.join(base, main);
    if (!has(entry) && !has(`${entry}.js`) && !has(path.join(entry, 'index.js'))) missing.push(pkg);
  }
  if (!missing.includes('koffi') && !has(path.join('node_modules', 'koffi', 'build', 'koffi', koffiNativeDir(), 'koffi.node'))) {
    missing.push(`koffi (${koffiNativeDir()} binary)`);
  }
  return missing;
}

function isComplete(appDir) {
  return missingFiles(appDir).length === 0;
}

function versionOf(appDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version || '0.0.0';
  } catch (e) {
    return '0.0.0';
  }
}

function cmpVersion(a, b) {
  const pa = String(a || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function currentName(installDir) {
  try {
    const name = fs.readFileSync(path.join(installDir, POINTER), 'utf8').trim();
    if (APP_DIR_RE.test(name) && fs.existsSync(path.join(installDir, name, 'src', 'main.js'))) return name;
  } catch (e) {
    /* legacy layout */
  }
  return 'app';
}

function setCurrent(installDir, name) {
  const file = path.join(installDir, POINTER);
  fs.writeFileSync(`${file}.tmp`, name);
  renameRetry(`${file}.tmp`, file);
}

/**
 * Move a verified, freshly unpacked app folder into the install folder under a name that is not in
 * use. Throws (and changes nothing) when the staged copy is incomplete. Returns the folder name.
 */
function place(installDir, stagedAppDir, version) {
  const missing = missingFiles(stagedAppDir);
  if (missing.length) throw new Error(`the new copy is incomplete (missing ${missing.join(', ')}); nothing was changed`);
  let name = `app-${version}`;
  if (fs.existsSync(path.join(installDir, name))) name = `app-${version}-${Date.now().toString(36)}`;
  const placed = path.join(installDir, name);
  try {
    renameRetry(stagedAppDir, placed);
  } catch (error) {
    // still locked by a scanner: copy instead (the copy is verified below like a move)
    fs.rmSync(placed, { recursive: true, force: true });
    fs.cpSync(stagedAppDir, placed, { recursive: true });
  }
  const after = missingFiles(placed);
  if (after.length) throw new Error(`the new copy is incomplete after moving it (missing ${after.join(', ')})`);
  return name;
}

/** Remove a folder only if it can be moved out of the way first (= nothing inside is in use). */
function retire(installDir, name) {
  const from = path.join(installDir, name);
  const trash = path.join(installDir, `trash-${Date.now().toString(36)}-${name}`);
  try {
    fs.renameSync(from, trash);
  } catch (e) {
    return false; // busy: next run
  }
  try {
    fs.rmSync(trash, { recursive: true, force: true });
  } catch (e) {
    /* leftovers of trash-* are removed next time; they are never used */
  }
  return true;
}

/** Best-effort removal of everything except the folders in keep. Never throws. */
function cleanup(installDir, keep) {
  let names = [];
  try {
    names = fs.readdirSync(installDir);
  } catch (e) {
    return;
  }
  for (const name of names) {
    const full = path.join(installDir, name);
    try {
      if (APP_DIR_RE.test(name) && !keep.includes(name) && fs.statSync(full).isDirectory()) retire(installDir, name);
      else if (/^trash-/.test(name) || /^app\.(old|new)-\d+$/.test(name) || name === 'updates') fs.rmSync(full, { recursive: true, force: true });
      else if (/\.(old|bad)-\d+$/.test(name)) fs.rmSync(full, { force: true });
    } catch (e) {
      /* in use: next run */
    }
  }
}

/** Remove leftovers: incomplete (damaged) folders other than the current one, and trash-*. */
function tidy(installDir) {
  const cur = currentName(installDir);
  let names = [];
  try {
    names = fs.readdirSync(installDir);
  } catch (e) {
    return;
  }
  for (const name of names) {
    try {
      if (APP_DIR_RE.test(name) && name !== cur && fs.statSync(path.join(installDir, name)).isDirectory() && !isComplete(path.join(installDir, name))) retire(installDir, name);
      else if (/^trash-/.test(name)) fs.rmSync(path.join(installDir, name), { recursive: true, force: true });
    } catch (e) {
      /* next run */
    }
  }
}

/** Folder to start from: the current one if complete, else the newest complete one, else current. */
function bestAppDir(installDir) {
  const cur = currentName(installDir);
  if (isComplete(path.join(installDir, cur))) return path.join(installDir, cur);
  let best = null;
  try {
    for (const name of fs.readdirSync(installDir)) {
      if (!APP_DIR_RE.test(name)) continue;
      const dir = path.join(installDir, name);
      if (!isComplete(dir)) continue;
      if (!best || cmpVersion(versionOf(dir), versionOf(best)) > 0) best = dir;
    }
  } catch (e) {
    /* fall through */
  }
  return best || path.join(installDir, cur);
}

module.exports = { renameRetry, APP_DIR_RE, missingFiles, isComplete, versionOf, cmpVersion, currentName, setCurrent, place, retire, cleanup, tidy, bestAppDir };
