'use strict';
/**
 * Dependency-free logger: one file per day per stream (14 days kept), never throws, keeps the
 * last lines in memory for the status page.
 */
const fs = require('node:fs');
const path = require('node:path');
const { LOG_DIR } = require('./env');

const KEEP_DAYS = 14;
const RING_SIZE = 400;

function day(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

function stamp(d) {
  const z = (n, l = 2) => String(n).padStart(l, '0');
  return `${day(d)} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`;
}

function prune(stream) {
  try {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    for (const name of fs.readdirSync(LOG_DIR)) {
      if (!name.startsWith(`${stream}-`) || !name.endsWith('.log')) continue;
      const full = path.join(LOG_DIR, name);
      if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
    }
  } catch (e) {
    /* ignore */
  }
}

function safeText(v) {
  if (v instanceof Error) return v.stack || v.message;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch (e) {
    return String(v);
  }
}

function createLogger(stream, opts) {
  const options = opts || {};
  const ring = [];
  let currentDay = '';
  let fd = null;

  function open(now) {
    const d = day(now);
    if (d === currentDay && fd !== null) return;
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch (e) {
      /* ignore */
    }
    fd = null;
    currentDay = d;
    try {
      fd = fs.openSync(path.join(LOG_DIR, `${stream}-${d}.log`), 'a');
    } catch (e) {
      fd = null;
    }
    prune(stream);
  }

  function write(level, args) {
    const now = new Date();
    const text = args.map(safeText).join(' ');
    const line = `${stamp(now)} ${level.padEnd(5)} ${text}`;
    ring.push({ at: now.getTime(), level, text });
    if (ring.length > RING_SIZE) ring.shift();
    open(now);
    if (fd !== null) {
      try {
        fs.writeSync(fd, `${line}\n`);
      } catch (e) {
        /* disk full / locked: keep running */
      }
    }
    if (options.echo) {
      try {
        process.stdout.write(`${line}\n`);
      } catch (e) {
        /* no console (GUI subsystem) */
      }
    }
  }

  return {
    info: (...a) => write('INFO', a),
    warn: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
    raw: (level, text) => write(level, [text]),
    recent: (n) => ring.slice(-(n || 200)),
  };
}

module.exports = { createLogger };
