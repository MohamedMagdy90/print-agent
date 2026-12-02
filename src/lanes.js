'use strict';
/**
 * One lane per printer - the fix for "one printer disconnected = all printers dead". Each printer
 * has its own queue and health: a dead kitchen printer fails only its own tickets, fast, while
 * the receipt printer keeps printing at full speed.
 *   - FIFO per printer; cash drawer kicks jump the queue
 *   - jobs older than the TTL are dropped rather than printed late
 *   - an offline printer is marked down at once and probed in the background; it is back the
 *     moment the probe succeeds
 */

const OFFLINE_KINDS = new Set(['offline', 'printer_offline', 'refused_no_fallback']);
const STUCK_KINDS = new Set(['timeout', 'spool_timeout', 'reset']);

class Lane {
  constructor(key, deps) {
    this.key = key;
    this.deps = deps;
    this.queue = [];
    this.running = false;
    this.current = null;
    this.down = false;
    this.downSince = 0;
    this.downReason = '';
    this.failStreak = 0;
    this.nextProbeAt = 0;
    this.probing = false;
    this.stats = { ok: 0, failed: 0, dropped: 0, lastMs: 0, lastError: null, lastOkAt: 0, lastJobAt: 0 };
  }

  submit(job) {
    return new Promise((resolve) => {
      job.resolve = resolve;
      job.at = job.at || Date.now();
      if (this.queue.length >= this.deps.maxQueue()) {
        // Shed the oldest ticket (the cashier is at the newest one); never a drawer kick.
        const idx = this.queue.findIndex((j) => j.kind !== 'drawer');
        if (idx >= 0) {
          const old = this.queue.splice(idx, 1)[0];
          this.stats.dropped += 1;
          this.finish(old, { ok: false, reason: 'dropped', message: 'queue full, oldest ticket dropped' });
        }
      }
      if (job.kind === 'drawer') {
        let at = 0;
        while (at < this.queue.length && this.queue[at].kind === 'drawer') at += 1;
        this.queue.splice(at, 0, job);
      } else {
        this.queue.push(job);
      }
      this.pump();
    });
  }

  finish(job, result) {
    if (job.done) return;
    job.done = true;
    this.stats.lastJobAt = Date.now();
    try {
      this.deps.onResult(this, job, result);
    } catch (e) {
      /* reporting never breaks printing */
    }
    job.resolve(result);
  }

  markDown(reason) {
    if (!this.down) {
      this.down = true;
      this.downSince = Date.now();
      this.deps.log.warn(`printer "${this.key}" is DOWN: ${reason}`);
    }
    this.downReason = reason;
    this.nextProbeAt = Date.now() + 3000;
  }

  markUp(why) {
    if (this.down) this.deps.log.info(`printer "${this.key}" is back (${why}) after ${Math.round((Date.now() - this.downSince) / 1000)}s`);
    this.down = false;
    this.downReason = '';
    this.failStreak = 0;
  }

  /** While down: true if the printer answers again. A null probe = cannot tell: allow a trial. */
  async probeNow() {
    if (this.probing) return !this.down;
    this.probing = true;
    try {
      const r = await this.deps.probe(this.key);
      if (r === null || r === undefined) {
        if (Date.now() >= this.nextProbeAt) {
          this.nextProbeAt = Date.now() + 5000;
          return true;
        }
        return false;
      }
      if (r.ok) {
        this.markUp('answered probe');
        return true;
      }
      this.nextProbeAt = Date.now() + 3000;
      if (r.reason) this.downReason = r.reason;
      return false;
    } catch (e) {
      return false;
    } finally {
      this.probing = false;
    }
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        const ttl = job.kind === 'drawer' ? this.deps.drawerTtlMs() : this.deps.jobTtlMs();
        if (Date.now() - job.at > ttl || (job.expiresAt && Date.now() >= job.expiresAt)) {
          this.stats.dropped += 1;
          this.finish(job, { ok: false, reason: 'expired', message: 'ticket waited too long and was not printed' });
          continue;
        }
        if (this.down) {
          const back = Date.now() >= this.nextProbeAt ? await this.probeNow() : false;
          if (!back) {
            this.stats.failed += 1;
            this.finish(job, {
              ok: false,
              reason: 'printer_offline',
              message: `Printer "${this.key}" is offline${this.downReason ? `: ${this.downReason}` : ''}`,
            });
            continue;
          }
        }
        const started = Date.now();
        this.current = job;
        try {
          const out = await this.deps.execute(job);
          const ms = Date.now() - started;
          this.stats.ok += 1;
          this.stats.lastMs = ms;
          this.stats.lastOkAt = Date.now();
          this.failStreak = 0;
          if (this.down) this.markUp('printed');
          this.finish(job, Object.assign({ ok: true, ms }, out || {}));
        } catch (error) {
          const kind = (error && error.kind) || 'failed';
          this.stats.failed += 1;
          this.stats.lastError = `${kind}: ${error && error.message}`;
          if (OFFLINE_KINDS.has(kind)) this.markDown(error.message);
          else if (STUCK_KINDS.has(kind)) {
            this.failStreak += 1;
            if (this.failStreak >= 2) this.markDown(error.message);
          }
          this.finish(job, { ok: false, reason: kind, message: error && error.message, ms: Date.now() - started });
        } finally {
          this.current = null;
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length) this.pump();
    }
  }

  info() {
    return {
      queued: this.queue.length,
      busy: Boolean(this.current),
      down: this.down,
      downSince: this.downSince || null,
      downReason: this.downReason || null,
      stats: Object.assign({}, this.stats),
    };
  }
}

class LaneManager {
  constructor(deps) {
    this.deps = deps;
    this.lanes = new Map();
    // Background health checks: a printer comes back without waiting for the next ticket.
    setInterval(() => {
      for (const lane of this.lanes.values()) {
        if (lane.down && !lane.running && Date.now() >= lane.nextProbeAt) lane.probeNow().catch(() => {});
      }
    }, 2000).unref();
  }

  lane(name) {
    const key = String(name).toLowerCase();
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = new Lane(String(name), this.deps);
      this.lanes.set(key, lane);
    }
    return lane;
  }

  get(name) {
    return this.lanes.get(String(name).toLowerCase()) || null;
  }

  busy() {
    for (const lane of this.lanes.values()) if (lane.running || lane.queue.length) return true;
    return false;
  }
}

module.exports = { LaneManager, Lane };
