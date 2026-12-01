'use strict';
/**
 * Background printer health (every 15 s), so a disconnected printer shows as offline on the
 * status page and in the POS before a ticket fails.
 *   - network printers (direct ESC/POS): a quick TCP connect to the printer's port (no data sent)
 *   - Windows printers: Windows' own status from the periodic printer list
 * A printer that is busy printing is not probed. An offline network printer is marked down in its
 * lane (tickets fail fast); it is marked up the moment it answers again.
 */
const { probeTcp } = require('./transport/tcp');

const INTERVAL_MS = 15000;

class HealthMonitor {
  constructor(opts) {
    this.registry = opts.registry;
    this.lanes = opts.lanes;
    this.log = opts.log;
    this.state = new Map(); // lower-case name -> { state, reason, since, checkedAt }
    this.running = false;
  }

  start() {
    setTimeout(() => this.tick().catch(() => {}), 3000).unref();
    setInterval(() => this.tick().catch(() => {}), INTERVAL_MS).unref();
  }

  set(name, state, reason) {
    const key = name.toLowerCase();
    const prev = this.state.get(key);
    const since = prev && prev.state === state ? prev.since : Date.now();
    this.state.set(key, { state, reason: reason || '', since, checkedAt: Date.now() });
    if (prev && prev.state !== state) this.log.info(`health: "${name}" is now ${state}${reason ? ` (${reason})` : ''}`);
  }

  async checkOne(desc) {
    const lane = this.lanes.get(desc.name);
    if (lane && (lane.running || lane.queue.length)) return; // printing right now
    const prof = this.registry.profile(desc, {});
    if (prof.ip && prof.mode === 'escpos') {
      const r = await probeTcp(prof.ip, prof.tcpPort, 1500);
      if (r.ok) {
        this.set(desc.name, 'online', '');
        if (lane && lane.down) lane.markUp('health check');
      } else {
        const reason = `${prof.ip}:${prof.tcpPort} is not answering (${r.kind})`;
        this.set(desc.name, 'offline', reason);
        this.lanes.lane(desc.name).markDown(reason);
      }
      return;
    }
    if (desc.source === 'windows') {
      this.set(desc.name, desc.down ? 'offline' : 'online', desc.down ? `Windows reports: ${desc.statusText}` : '');
    }
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all(this.registry.all().map((d) => this.checkOne(d).catch(() => {})));
    } finally {
      this.running = false;
    }
  }

  /** Effective health: a printer that just failed a ticket counts as offline immediately. */
  of(desc) {
    const lane = this.lanes.get(desc.name);
    if (lane && lane.down) return { state: 'offline', reason: lane.downReason || '', since: lane.downSince || Date.now() };
    const h = this.state.get(desc.name.toLowerCase());
    if (h) return h;
    if (desc.down) return { state: 'offline', reason: desc.statusText || '', since: null };
    return { state: 'unknown', reason: '', since: null };
  }
}

module.exports = { HealthMonitor };
