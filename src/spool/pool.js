'use strict';
/**
 * Agent side of Windows printing:
 *   discovery worker   - printer list and status (short deadlines)
 *   one worker/printer - printing; a hung driver only freezes its own worker, which is killed at
 *                        the deadline and replaced. Other printers keep printing.
 */
const { WorkerProcess, WorkerError } = require('../workerProcess');

class SpoolPool {
  constructor(opts) {
    this.log = opts.log;
    this.outputTimeoutMs = opts.outputTimeoutMs || 20000;
    this.discovery = new WorkerProcess({ role: 'spool', label: 'spooler', log: this.log, startTimeoutMs: 20000 });
    this.printers = new Map();
  }

  workerFor(name) {
    const key = String(name).toLowerCase();
    let w = this.printers.get(key);
    if (!w) {
      w = new WorkerProcess({
        role: 'spool',
        label: `spool:${name}`,
        log: this.log,
        startTimeoutMs: 20000,
        idleMs: 30 * 60 * 1000,
      });
      this.printers.set(key, w);
    }
    return w;
  }

  async list() {
    try {
      return await this.discovery.request('list', { level: 2 }, 12000);
    } catch (error) {
      // Level 2 can block on an unreachable print server; level 4 is local-only and fast.
      if (error instanceof WorkerError && (error.kind === 'timeout' || error.kind === 'killed')) {
        this.log.warn('full printer list timed out (unreachable shared printer?); using the quick list');
        return this.discovery.request('list', { level: 4 }, 6000);
      }
      throw error;
    }
  }

  status(name) {
    // One discovery worker serves every printer. In a rush with many driver printers, a status
    // check that cannot start within 3 s is skipped (callers treat that as "unknown" and print)
    // instead of piling up until the worker is restarted.
    return this.discovery.request('status', { name }, 5000, { queueTimeoutMs: 3000 });
  }

  caps(name) {
    return this.workerFor(name).request('caps', { name }, 8000);
  }

  raw(name, data, doc) {
    return this.workerFor(name).request('raw', { name, data, doc }, this.outputTimeoutMs);
  }

  gdi(name, image, doc) {
    return this.workerFor(name).request('gdi', { name, image, doc }, this.outputTimeoutMs);
  }

  info() {
    return { discovery: this.discovery.info(), printers: Array.from(this.printers.values()).map((w) => w.info()) };
  }
}

module.exports = { SpoolPool };
