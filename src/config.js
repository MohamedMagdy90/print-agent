'use strict';
/**
 * Agent settings (ProgramData\SoftwariPrintAgent\config.json).
 *
 * Zero configuration: every value has a safe default and printers are profiled automatically.
 * The file only holds what a technician changed on the status page. A corrupt file is moved aside
 * and defaults are used - a bad edit must never stop printing.
 */
const fs = require('node:fs');
const { CONFIG_FILE } = require('./env');

const DEFAULTS = {
  port: 2182,
  controlPort: 2183,
  /** Also listen on the LAN (off: only this PC can use the agent). */
  listenLan: false,
  /**
   * Sites allowed to open the cash drawer. Printing stays open to any site, exactly like the
   * previous agent, so a POS on an unexpected domain never loses receipts.
   */
  drawerOrigins: [
    'https://softwari.com',
    'https://*.softwari.com',
    'https://solutionpos.co',
    'https://*.solutionpos.co',
    'https://solutionsystem.co',
    'https://*.solutionsystem.co',
    'https://softwery.com',
    'https://*.softwery.com',
    'http://localhost:*',
    'http://127.0.0.1:*',
  ],
  /** Optional explicit renderer (msedge.exe / chrome.exe). Empty = auto-detect. */
  browserPath: '',
  render: {
    /** Tickets rendered at once (1-4). 2 measured best with 50 printers; more pages compete. */
    pages: 2,
    /** Longest one ticket may take to render; only that ticket fails, the renderer keeps running. */
    timeoutMs: 15000,
    assetTimeoutMs: 4000,
    recycleAfterJobs: 400,
  },
  print: {
    /** Answer the POS within this time even if still printing (the POS waits 8 s). */
    respondWithinMs: 6000,
    /** A ticket not printed within 2 minutes is dropped, not printed late. */
    jobTtlMs: 120000,
    maxQueue: 60,
    outputTimeoutMs: 20000,
  },
  /** Per printer overrides, keyed by lower-case printer name. */
  printers: {},
  /** LAN printers not installed in Windows: [{ name, ip, port, paperMm }] */
  networkPrinters: [],
  /** Quiet restart once a day (03:00-05:00) when idle. */
  maintenanceRestart: true,
  /** Signed automatic updates (checked by the SYSTEM updater task every 6 h). */
  updates: { enabled: true },
};

const PRINTER_DEFAULTS = {
  /** auto | escpos (fast, direct) | driver (Windows driver, any printer) */
  mode: 'auto',
  /** 0 = auto (from name), 80 or 58 */
  paperMm: 0,
  /** 0 = auto from paper (80 mm = 576 dots, 58 mm = 384). Some 80 mm models use 512. */
  dots: 0,
  /** light | normal | dark */
  darkness: 'normal',
  cut: true,
  feedLines: 4,
  /** 2 | 5 | both */
  drawerPin: '2',
  tcpPort: 9100,
};

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function merge(base, over) {
  if (!isObj(over)) return clone(base);
  const out = {};
  for (const key of Object.keys(base)) {
    const b = base[key];
    const o = over[key];
    if (o === undefined) out[key] = clone(b);
    else if (isObj(b) && Object.keys(b).length) out[key] = merge(b, o);
    else out[key] = o;
  }
  for (const key of Object.keys(over)) if (!(key in out)) out[key] = over[key];
  return out;
}

let cache = null;

function load(log) {
  let raw = null;
  try {
    if (fs.existsSync(CONFIG_FILE)) raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (error) {
    const aside = `${CONFIG_FILE}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(CONFIG_FILE, aside);
    } catch (e) {
      /* ignore */
    }
    if (log) log.error(`config.json was unreadable, moved to ${aside}; using defaults`, error.message);
    raw = null;
  }
  cache = merge(DEFAULTS, raw || {});
  if (!isObj(cache.printers)) cache.printers = {};
  if (!Array.isArray(cache.networkPrinters)) cache.networkPrinters = [];
  if (!Array.isArray(cache.drawerOrigins)) cache.drawerOrigins = DEFAULTS.drawerOrigins.slice();
  return cache;
}

function get() {
  return cache || load();
}

/** Atomic write: a power cut during save leaves the previous file intact. */
function save(next, log) {
  cache = next;
  const tmp = `${CONFIG_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, CONFIG_FILE);
    return true;
  } catch (error) {
    if (log) log.error('Could not save config.json', error.message);
    return false;
  }
}

function printerSettings(name) {
  const own = get().printers[String(name || '').toLowerCase()] || {};
  return Object.assign({}, PRINTER_DEFAULTS, own);
}

function updatePrinter(name, patch, log) {
  const cfg = get();
  const key = String(name || '').toLowerCase();
  const allowed = Object.keys(PRINTER_DEFAULTS);
  const current = Object.assign({}, cfg.printers[key] || {});
  for (const k of Object.keys(patch || {})) if (allowed.includes(k)) current[k] = patch[k];
  cfg.printers[key] = current;
  save(cfg, log);
  return printerSettings(name);
}

module.exports = { DEFAULTS, PRINTER_DEFAULTS, load, get, save, printerSettings, updatePrinter };
