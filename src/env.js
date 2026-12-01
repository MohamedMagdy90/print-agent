'use strict';
/**
 * Paths, platform facts and child-process launch helpers shared by every role.
 *
 * The agent ships as a Node single-executable (SoftwariPrintAgent.exe) next to an `app` folder.
 * In development it runs as `node src/main.js`. Both cases are handled here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const APP_DIR = path.resolve(__dirname, '..');
const MAIN_JS = path.join(APP_DIR, 'src', 'main.js');
const PRODUCT = 'Softwari Print Agent';
const VERSION = (() => {
  try {
    return require(path.join(APP_DIR, 'package.json')).version || '0.0.0';
  } catch (e) {
    return '0.0.0';
  }
})();

function isSea() {
  try {
    return require('node:sea').isSea();
  } catch (e) {
    return false;
  }
}

/** Machine-wide data folder, shared by every Windows user (installer grants Users modify). */
function dataDir() {
  if (process.env.SPA_DATA_DIR) return path.resolve(process.env.SPA_DATA_DIR);
  if (IS_WIN) {
    const base = process.env.ProgramData || process.env.ALLUSERSPROFILE || 'C:\\ProgramData';
    return path.join(base, 'SoftwariPrintAgent');
  }
  return path.join(os.homedir(), '.softwari-print-agent');
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    /* reported by whoever writes there */
  }
  return dir;
}

const DATA_DIR = ensureDir(dataDir());
const LOG_DIR = ensureDir(path.join(DATA_DIR, 'logs'));
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

/** Command to start another role of this program (works for SEA and plain node). */
function roleCommand(role, extra) {
  const args = isSea() ? [] : [MAIN_JS];
  args.push(`--role=${role}`);
  if (extra && extra.length) args.push(...extra);
  return { command: process.execPath, args };
}

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => typeof a === 'string' && a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

/** Kill a process and everything it started. Never throws. */
function killTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) {
      const { spawn } = require('node:child_process');
      const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      p.on('error', () => {});
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (e) {
    /* already gone */
  }
}

module.exports = {
  IS_WIN,
  APP_DIR,
  MAIN_JS,
  PRODUCT,
  VERSION,
  DATA_DIR,
  LOG_DIR,
  CONFIG_FILE,
  isSea,
  ensureDir,
  roleCommand,
  argValue,
  killTree,
};
