'use strict';
/**
 * Turns a queued job into paper:
 *   escpos + IP        -> render -> ESC/POS raster -> TCP 9100 straight to the printer
 *   escpos + USB/share -> render -> ESC/POS raster -> Windows spooler (RAW)
 *   driver             -> render at the driver's resolution -> Windows driver (GDI)
 *   drawer             -> ESC p pulse, same routes as escpos
 */
const { WorkerProcess, WorkerError } = require('./workerProcess');
const { sendTcp, probeTcp } = require('./transport/tcp');
const { drawerKick, encodeText } = require('./escpos');
const config = require('./config');

function err(kind, message) {
  const e = new Error(message);
  e.kind = kind;
  return e;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

/** Extra time the agent allows a render beyond its in-browser limit before it restarts the renderer. */
const STUCK_GRACE_MS = 5000;

class Renderer {
  constructor(log) {
    this.log = log;
    const cfg = config.get();
    // Load test (test/load-test.js, 50 printers, ~15 tickets/s): 2 pages kept the busiest printer
    // at p90 0.55 s; 4 pages made renders compete for the same browser (p90 7-8 s). Keep 2.
    this.pages = Math.max(1, Math.min(4, Number(cfg.render.pages) || 2));
    this.worker = new WorkerProcess({
      role: 'render',
      args: [`--pages=${this.pages}`].concat(cfg.browserPath ? [`--browser=${cfg.browserPath}`] : []),
      label: 'renderer',
      log,
      startTimeoutMs: 60000,
      maxConcurrent: this.pages,
    });
    this.sinceStart = 0;
  }

  /** Start the browser in the background so the first ticket is already fast. */
  warm() {
    this.worker
      .start()
      .then((info) => {
        this.log.info(`renderer ready: ${info.version || ''} (${info.browser || ''})`);
        return this.worker.request('render', { html: '<p style="font:12px sans-serif">warm-up</p>', cssWidth: 272, dots: 576, output: 'gray' }, 20000);
      })
      .catch((error) => this.log.error('renderer could not start:', error.message));
  }

  /**
   * @param payload  render request
   * @param deadline epoch ms after which the ticket is worthless (its 2-minute lifetime); waiting
   *                 for a free page never goes past it.
   */
  async render(payload, deadline) {
    const cfg = config.get();
    const recycleAfter = Number(cfg.render.recycleAfterJobs) || 400;
    const idle = this.worker.inflight === 0 && this.worker.waiting.length === 0;
    if (idle && this.worker.stats.served - this.sinceStart >= recycleAfter) {
      // A fresh browser every few hundred tickets keeps memory flat on PCs that never reboot.
      this.sinceStart = this.worker.stats.served;
      this.log.info('recycling renderer');
      this.worker.stop();
    }
    const timeout = Number(cfg.render.timeoutMs) || 15000;
    const full = Object.assign({ assetTimeoutMs: Number(cfg.render.assetTimeoutMs) || 4000, renderTimeoutMs: timeout }, payload);
    const attempt = () => {
      const queueTimeoutMs = deadline ? Math.max(1000, deadline - Date.now()) : 0;
      return this.worker.request('render', full, timeout + STUCK_GRACE_MS, { queueTimeoutMs });
    };
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof WorkerError && error.kind === 'queue_timeout') {
        throw err('expired', 'ticket waited too long for the renderer and was not printed');
      }
      if (error instanceof WorkerError && error.kind === 'render_timeout') {
        // This ticket itself is slow (huge/broken HTML). Retrying would double the load in a rush.
        throw err('render_failed', error.message);
      }
      // The renderer process died (crash, or replaced because it stopped answering). Nothing
      // reached the printer and it was not this ticket's fault: one retry on a fresh renderer.
      if (error instanceof WorkerError && ['crashed', 'killed', 'timeout'].includes(error.kind) && !(deadline && Date.now() >= deadline)) {
        this.log.warn(`render ${error.kind}; retrying once on a fresh renderer`);
        try {
          return await attempt();
        } catch (again) {
          if (again instanceof WorkerError && again.kind === 'queue_timeout') throw err('expired', 'ticket waited too long for the renderer and was not printed');
          throw err('render_failed', again.message);
        }
      }
      throw err('render_failed', error.message);
    }
  }

  info() {
    return this.worker.info();
  }
}

class Executor {
  constructor(opts) {
    this.log = opts.log;
    this.registry = opts.registry;
    this.spool = opts.spool;
    this.renderer = opts.renderer;
    this.capsCache = new Map();
  }

  async caps(name) {
    const hit = this.capsCache.get(name);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.caps;
    const caps = await this.spool.caps(name);
    this.capsCache.set(name, { at: Date.now(), caps });
    return caps;
  }

  spoolError(error) {
    if (error instanceof WorkerError) {
      if (error.kind === 'timeout' || error.kind === 'killed') return err('spool_timeout', `printer driver did not respond (${error.message})`);
      return err('spool_failed', error.message);
    }
    return error;
  }

  async guardWindowsStatus(name) {
    const st = await this.registry.windowsStatus(name);
    if (st && st.down) throw err('printer_offline', `Windows reports "${name}" ${st.statusText}`);
  }

  /** Raw bytes to an ESC/POS printer by the best route. */
  async sendBytes(profile, bytes, doc) {
    const prof = Object.assign({}, profile);
    if (prof.ip) {
      try {
        const r = await sendTcp({
          host: prof.ip,
          port: prof.tcpPort,
          data: bytes,
          totalTimeoutMs: Number(config.get().print.outputTimeoutMs) || 20000,
        });
        return { route: `tcp ${prof.ip}:${prof.tcpPort}`, bytes: r.bytes };
      } catch (error) {
        // Something answers but it is not a raw port (LPR, custom port): let Windows deliver it.
        if (error.kind === 'refused' && prof.source === 'windows' && this.spool) {
          this.log.warn(`${prof.name}: ${prof.ip}:${prof.tcpPort} refused raw printing; using the Windows queue`);
        } else {
          throw err(error.kind === 'refused' ? 'refused_no_fallback' : error.kind, error.message);
        }
      }
    }
    if (!this.spool) throw err('failed', 'No route to printer');
    await this.guardWindowsStatus(prof.name);
    try {
      const r = await this.spool.raw(prof.name, bytes, doc);
      return { route: 'windows raw', bytes: r.bytes };
    } catch (error) {
      throw this.spoolError(error);
    }
  }

  async execute(job) {
    const prof = job.profile;
    // When this ticket stops being worth printing (lane TTL or the server's expiry).
    const ttl = Number(config.get().print.jobTtlMs) || 120000;
    const deadline = Math.min(job.expiresAt || Infinity, (job.at || Date.now()) + ttl);
    if (job.kind === 'drawer') return { route: (await this.sendBytes(prof, drawerKick(prof.drawerPin), 'Cash drawer')).route };
    if (job.kind === 'raw') return { route: (await this.sendBytes(prof, job.bytes, job.doc)).route };
    if (job.kind === 'text' && prof.mode === 'escpos') {
      return { route: (await this.sendBytes(prof, encodeText(job.text, prof), job.doc)).route };
    }
    const html = job.kind === 'text' ? `<pre style="font:13px monospace;white-space:pre-wrap">${escapeHtml(job.text)}</pre>` : job.html;

    if (prof.mode === 'escpos') {
      // Printer shown offline: one quick connection test first, so a dead printer fails in
      // milliseconds instead of after rendering. A printer that was only busy prints normally.
      if (prof.ip && this.health && this.health.isSuspect(prof.name)) {
        const r = await probeTcp(prof.ip, prof.tcpPort, 1500);
        if (!r.ok && r.kind === 'offline') throw err('offline', `${prof.ip}:${prof.tcpPort} is not answering`);
        if (!r.ok && prof.source !== 'windows') throw err('refused_no_fallback', `${prof.ip}:${prof.tcpPort} refuses connections`);
      }
      const t0 = Date.now();
      const bytes = await this.renderer.render({
        html,
        baseUrl: job.baseUrl,
        cssWidth: prof.cssWidth,
        dots: prof.dots,
        output: 'escpos',
        escpos: { darkness: prof.darkness, cut: prof.cut, feedLines: prof.feedLines },
      }, deadline);
      const renderMs = Date.now() - t0;
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { route: (await this.sendBytes(prof, buf, job.doc)).route, renderMs };
    }

    if (!this.spool) throw err('failed', 'Windows driver printing is only available on Windows');
    await this.guardWindowsStatus(prof.name);
    let caps;
    try {
      caps = await this.caps(prof.name);
    } catch (error) {
      throw this.spoolError(error);
    }
    const cssWidth = Math.max(120, Math.round((caps.horzRes * 96) / caps.dpiX));
    const dots = Math.max(64, Math.min(caps.horzRes, Math.round(cssWidth * 3)));
    const t0 = Date.now();
    const image = await this.renderer.render({ html, baseUrl: job.baseUrl, cssWidth, dots, output: 'gray' }, deadline);
    const renderMs = Date.now() - t0;
    try {
      const r = await this.spool.gdi(prof.name, image, job.doc);
      return { route: `windows driver (${r.pages} page${r.pages === 1 ? '' : 's'})`, renderMs };
    } catch (error) {
      throw this.spoolError(error);
    }
  }

  /** Health check while a printer is down. null = cannot tell. */
  async probe(name) {
    const desc = this.registry.find(name);
    if (!desc) return { ok: false, reason: 'printer not found' };
    const prof = this.registry.profile(desc, {});
    if (prof.ip && prof.mode === 'escpos') {
      const r = await probeTcp(prof.ip, prof.tcpPort, 1500);
      return r.ok ? { ok: true } : { ok: false, reason: `${prof.ip}:${prof.tcpPort} ${r.kind}` };
    }
    if (this.spool && desc.source === 'windows') {
      const st = await this.registry.windowsStatus(desc.name);
      if (!st) return null;
      return st.down ? { ok: false, reason: st.statusText } : { ok: true };
    }
    return null;
  }
}

module.exports = { Renderer, Executor };
