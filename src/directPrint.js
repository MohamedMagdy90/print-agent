'use strict';
/**
 * Direct-print protocol (not enabled until paired by the local administrator).
 * POST /pair { code, installation_id, name, version, printers } ->
 *   { device_id, device_token, label, room }
 * POST /inventory (device Bearer token) { printers: [{ printerName }] (max 500) } -> { ok: true }
 *   sent when the printer list changes and every 10 min (older servers: ?printers= on /jobs/next)
 * GET /jobs/next?wait=20&max=10 (same token) -> { job: null | Job, jobs?: Job[], renew_token? }
 *   jobs = up to `max` leased jobs (older servers send only `job`). renew_token = a fresh device
 *   key; the agent saves it before using it, and the server keeps accepting the old key until the
 *   new one is used, so a crash in between never locks the PC out.
 * POST /jobs/:id/result (same token) { status, reason?, message? } -> { ok: true }
 * Job: { id, created_at, expires_at, payload: { printer, data, inv_no?, dot?, type? } }.
 * Server must authenticate the pairing code, scope devices/jobs to one tenant+till, lease each
 * job to ONE device, and never also route that job through a browser. No production endpoint yet.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { VERSION } = require('./env');

const LEGACY_ORIGIN = 'https://staging-pos.softwari.com'; // fallback for pairings created before server addresses were saved
const PREFIX = '/api/v1/print-agent';
const MAX_RESPONSE = 2 * 1024 * 1024;
const MAX_AGE = 120000;
const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const validId = (value) => typeof value === 'string' && SAFE_ID.test(value);
const TOKEN = /^[a-zA-Z0-9_.~-]{32,512}$/;
const TERMINAL = new Set(['printed', 'failed', 'expired', 'uncertain']);
/** Tickets being printed at once. Each printer's lane still prints its own tickets in order. */
const MAX_INFLIGHT = 32;
/** Jobs requested per poll. */
const BATCH = 10;
const MAX_PRINTERS = 500;
const INVENTORY_REFRESH_MS = 30000; // re-read the local printer list at most this often
const INVENTORY_RESEND_MS = 10 * 60 * 1000; // re-send an unchanged list this often

function normalizeServer(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch (e) {
    throw new Error('Enter the HTTPS POS server address shown in POS Print Settings');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTPS server address without a path, password, query or fragment');
  }
  return url.origin;
}

function atomicWrite(file, value) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('Saved direct-print data is unreadable; direct printing was stopped');
  }
}

/** Write BEFORE touching a printer; an interrupted write/print is never automatically replayed. */
class JobJournal {
  constructor(file) {
    this.file = file;
    const data = readJson(file, { version: 1, entries: {} });
    if (data.version !== 1 || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
      throw new Error('Invalid direct-print journal');
    }
    this.entries = data.entries;
    for (const [key, entry] of Object.entries(this.entries)) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !validId(entry.device) ||
        !validId(entry.id) ||
        key !== this.key(entry.device, entry.id) ||
        !/^[a-f0-9]{64}$/.test(entry.hash) ||
        !Number.isFinite(entry.at) ||
        !Number.isFinite(entry.expires)
      ) {
        throw new Error('Invalid direct-print journal entry');
      }
      if (entry.result && !TERMINAL.has(entry.result.status)) throw new Error('Invalid direct-print result');
      if (!entry.result) {
        entry.result = {
          status: 'uncertain',
          reason: 'agent_restarted',
          message: 'Agent restarted during this ticket. Check the printer before manually reprinting.'
        };
      }
    }
    this.save();
  }

  save() {
    atomicWrite(this.file, { version: 1, entries: this.entries });
  }

  key(device, id) {
    return crypto.createHash('sha256').update(`${device}:${id}`).digest('hex');
  }

  get(device, id) {
    return this.entries[this.key(device, id)];
  }

  begin(device, job, hash) {
    for (const [key, entry] of Object.entries(this.entries)) {
      if (entry.acknowledged && Date.now() - entry.expires > 24 * 3600000) delete this.entries[key];
    }
    if (Object.keys(this.entries).length >= 10000) throw new Error('Direct-print journal is full; no tickets were sent');
    const entry = {
      device,
      id: job.id,
      hash,
      at: Date.now(),
      expires: job.expires_at,
      acknowledged: false,
      result: null
    };
    this.entries[this.key(device, job.id)] = entry;
    this.save();
    return entry;
  }

  finish(entry, result) {
    entry.result = result;
    this.save();
  }

  acknowledged(entry) {
    entry.acknowledged = true;
    this.save();
  }

  pending(device) {
    return Object.values(this.entries).filter((e) => e.device === device && e.result && !e.acknowledged);
  }
}

function validateJob(job, now = Date.now()) {
  if (!job || typeof job !== 'object' || !validId(job.id)) throw new Error('Invalid direct-print job ID');
  const created = job.created_at;
  const expires = job.expires_at;
  if (
    !Number.isSafeInteger(created) ||
    !Number.isSafeInteger(expires) ||
    expires <= created ||
    expires - created > MAX_AGE ||
    created > now + 30000
  ) {
    throw new Error('Invalid direct-print job lifetime');
  }
  const p = job.payload;
  if (
    !p ||
    typeof p !== 'object' ||
    typeof p.printer !== 'string' ||
    !p.printer.trim() ||
    p.printer.length > 255 ||
    typeof p.data !== 'string' ||
    !p.data ||
    Buffer.byteLength(p.data) > 1024 * 1024
  ) {
    throw new Error('Invalid direct-print ticket');
  }
  // Remote drawer pulses and arbitrary raw commands are deliberately not part of this protocol.
  const type = String(p.type || 'html').toLowerCase();
  if (!['html', 'text', 'txt'].includes(type)) throw new Error('Unsupported direct-print ticket type');
  if (p.inv_no != null && (typeof p.inv_no !== 'string' || p.inv_no.length > 120)) {
    throw new Error('Invalid ticket reference');
  }
  const payload = { printer: p.printer.trim(), data: p.data, type, inv_no: p.inv_no || 'ticket', dot: p.dot === true };
  const hash = crypto.createHash('sha256').update(JSON.stringify({ created, expires, payload })).digest('hex');
  return { payload, hash, expired: expires <= now || now - created > MAX_AGE };
}

function validCredentials(value) {
  return (
    value &&
    validId(value.device_id) &&
    typeof value.device_token === 'string' &&
    TOKEN.test(value.device_token) &&
    typeof value.room === 'string' &&
    value.room.length > 0 &&
    value.room.length <= 255
  );
}

class DirectPrintClient {
  constructor({ dataDir, log, submit, printers, request, retryMs = 2000 }) {
    this.dataDir = dataDir;
    this.log = log;
    this.submit = submit;
    this.printers = printers;
    this.transport = request; // injectable only in tests; live requests use the saved HTTPS origin
    this.server = '';
    this.retryMs = retryMs;
    this.file = path.join(dataDir, 'direct-print-device.json');
    this.credentials = null;
    this.journal = null;
    this.inflight = new Map();
    this.controllers = new Set();
    this.generation = 0;
    this.running = false;
    this.pairing = false;
    this.state = 'unpaired';
    this.error = null;
    this.lastContactAt = null;
    this.lastResult = null;
    this.inventory = null; // { at, list }
    this.inventorySent = null; // { at, key }
    this.inventoryMode = 'post'; // 'query' for servers without POST /inventory
    this.inventoryRetryAt = 0;
    this.renewedAt = null;
  }

  info() {
    return {
      state: this.state,
      server: this.server || null,
      paired: Boolean(this.credentials),
      label: this.credentials?.label || null,
      room: this.credentials?.room || null,
      deviceId: this.credentials?.device_id || null,
      error: this.error,
      lastContactAt: this.lastContactAt,
      activeJobs: this.inflight.size,
      printersShared: this.inventorySent ? this.inventory?.list.length || 0 : 0,
      keyRenewedAt: this.renewedAt,
      lastResult: this.lastResult,
      pendingResults: this.journal && this.credentials
        ? this.journal.pending(this.credentials.device_id).length
        : 0
    };
  }

  init() {
    if (!this.journal) this.journal = new JobJournal(path.join(this.dataDir, 'direct-print-journal.json'));
  }

  start() {
    if (this.running) return;
    try {
      const value = readJson(this.file, null);
      if (!value) return;
      if (!validCredentials(value)) throw new Error('Saved device pairing is invalid; reconnect this PC');
      this.server = normalizeServer(value.server || LEGACY_ORIGIN);
      this.init();
      this.credentials = { ...value, server: this.server };
      this.launch();
    } catch (error) {
      this.state = 'blocked';
      this.error = error.message;
    }
  }

  async pair(code, server) {
    if (this.pairing || this.credentials || this.inflight.size) {
      throw new Error('Disconnect the current pairing and wait for printing to finish first');
    }
    if (!/^[0-9]{8}$/.test(String(code || ''))) {
      throw new Error('Enter the 8-digit pairing code from POS Print Settings');
    }
    this.server = normalizeServer(server);
    this.pairing = true;
    this.state = 'pairing';
    this.error = null;
    try {
      this.init();
      const value = await this.call('/pair', {
        method: 'POST',
        body: {
          code: String(code),
          installation_id: this.installationId(),
          name: 'Softwari Print Agent',
          version: VERSION,
          printers: (await this.printers()).slice(0, MAX_PRINTERS)
        }
      });
      if (!validCredentials(value)) throw new Error('The server returned an invalid device pairing');
      this.credentials = {
        device_id: value.device_id,
        device_token: value.device_token,
        room: value.room,
        server: this.server,
        label: String(value.label || 'Print station').slice(0, 120)
      };
      try {
        atomicWrite(this.file, this.credentials);
      } catch (error) {
        this.credentials = null;
        throw new Error('Could not save device pairing; direct printing was not enabled');
      }
      this.launch();
      return this.info();
    } catch (error) {
      this.state = 'unpaired';
      this.error = error.message;
      throw error;
    } finally {
      this.pairing = false;
    }
  }

  installationId() {
    const file = path.join(this.dataDir, 'direct-print-installation.json');
    let value = readJson(file, null);
    if (!value) {
      value = { id: crypto.randomBytes(24).toString('hex') };
      atomicWrite(file, value);
    }
    if (!validId(value.id)) throw new Error('Invalid saved installation ID');
    return value.id;
  }

  disconnect() {
    if (this.pairing) throw new Error('Wait for pairing to finish first');
    // Remove credentials BEFORE stopping, so a failed disk operation cannot secretly re-pair later.
    fs.rmSync(this.file, { force: true });
    this.stop();
    this.credentials = null;
    this.server = '';
    this.state = 'unpaired';
    this.error = null;
    this.lastContactAt = null;
    this.lastResult = null;
    this.inventorySent = null;
    this.inventoryMode = 'post';
    return this.info();
  }

  stop() {
    this.running = false;
    this.generation += 1;
    for (const controller of this.controllers) controller.abort();
  }

  launch() {
    this.running = true;
    const generation = ++this.generation;
    this.loop(generation).catch(() => {
      if (generation === this.generation) {
        this.running = false;
        this.state = 'blocked';
        this.error = 'Direct-print connection stopped unexpectedly';
      }
    });
  }

  async call(suffix, { method = 'GET', body, credentials = null, timeout = 30000 } = {}) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const options = { method, redirect: 'error', signal: controller.signal, headers: { Accept: 'application/json' } };
      if (credentials) options.headers.Authorization = `Bearer ${credentials.device_token}`;
      if (body !== undefined) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      const origin = normalizeServer(credentials?.server || this.server);
      if (credentials && origin !== this.server) throw new Error('Paired server mismatch');
      const response = await (this.transport || fetch)(`${origin}${PREFIX}${suffix}`, options);
      if (!response.ok) {
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {}
        }
        const error = new Error(
          response.status === 401 || response.status === 403
            ? 'Pairing refused or revoked. Reconnect this PC in POS Print Settings.'
            : `Print server returned HTTP ${response.status}`
        );
        error.status = response.status;
        throw error;
      }
      if (!/application\/json/i.test(response.headers.get('content-type') || '')) {
        throw new Error('Print server did not return JSON');
      }
      const reader = response.body.getReader();
      const parts = [];
      let length = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          length += part.value.length;
          if (length > MAX_RESPONSE) {
            await reader.cancel();
            throw new Error('Print response exceeded its size limit');
          }
          parts.push(Buffer.from(part.value));
        }
      } finally {
        reader.releaseLock();
      }
      let value;
      try {
        value = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch (error) {
        throw new Error('Print server returned invalid JSON');
      }
      this.lastContactAt = Date.now();
      return value;
    } catch (error) {
      if (error.status) throw error;
      // Never log a token, pairing code, response body or a fetch exception carrying request headers.
      throw new Error('Cannot reach the print service; check the connection and server setup');
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  async acknowledge(entry, credentials) {
    const result = await this.call(`/jobs/${encodeURIComponent(entry.id)}/result`, {
      method: 'POST',
      body: entry.result,
      credentials,
      timeout: 10000
    });
    if (!result || result.ok !== true) throw new Error('Print result was not acknowledged by the server');
    this.journal.acknowledged(entry);
  }

  async receive(job, credentials) {
    const checked = validateJob(job);
    const existing = this.journal.get(credentials.device_id, job.id);
    if (existing) {
      if (existing.hash !== checked.hash) {
        throw new Error('Server reused a print job ID for different content; ticket was blocked');
      }
      existing.acknowledged = false;
      this.journal.save();
      return existing;
    }
    const entry = this.journal.begin(credentials.device_id, job, checked.hash);
    let result;
    if (checked.expired) {
      result = { status: 'expired', reason: 'expired', message: 'Ticket expired before it reached this PC' };
    } else {
      try {
        const output = await this.submit(checked.payload, {
          origin: credentials.server || this.server,
          expiresAt: job.expires_at,
          waitForCompletion: true
        });
        if (!output || typeof output.ok !== 'boolean' || output.queued) {
          result = {
            status: 'uncertain',
            reason: 'completion_unknown',
            message: 'No final printer result. Check the printer before reprinting.'
          };
        } else {
          result = output.ok
            ? { status: 'printed' }
            : {
                status: ['timeout', 'spool_timeout', 'reset'].includes(output.reason)
                  ? 'uncertain'
                  : output.reason === 'expired'
                    ? 'expired'
                    : 'failed',
                reason: String(output.reason || 'failed').slice(0, 80),
                message: String(output.message || '').slice(0, 250)
              };
        }
      } catch (error) {
        result = {
          status: 'uncertain',
          reason: 'completion_unknown',
          message: 'Ticket completion could not be confirmed. Check the printer before reprinting.'
        };
      }
    }
    this.journal.finish(entry, result);
    this.lastResult = { id: job.id, at: Date.now(), ...result };
    this.log.info(`direct print ${job.id}: ${result.status}`);
    return entry;
  }

  async loop(generation) {
    let failures = 0;
    const alive = () => this.running && generation === this.generation;
    while (alive()) {
      const credentials = this.credentials;
      try {
        if (this.state !== 'online') this.state = 'connecting';
        for (const entry of this.journal.pending(credentials.device_id)) {
          if (!alive()) return;
          await this.acknowledge(entry, credentials);
        }
        if (this.inflight.size >= MAX_INFLIGHT) {
          await Promise.race(this.inflight.values());
          continue;
        }
        const printerQuery = await this.syncInventory(credentials);
        if (!alive()) return;
        const max = Math.min(BATCH, MAX_INFLIGHT - this.inflight.size);
        const response = await this.call(`/jobs/next?wait=20&max=${max}${printerQuery}`, { credentials });
        if (!alive()) return;
        if (!response || !Object.prototype.hasOwnProperty.call(response, 'job')) {
          throw new Error('Invalid direct-print server response');
        }
        this.state = 'online';
        this.error = null;
        failures = 0;
        if (response.renew_token !== undefined) this.renew(credentials, response.renew_token);
        const jobs = Array.isArray(response.jobs) ? response.jobs.slice(0, max) : response.job ? [response.job] : [];
        let started = 0;
        for (const job of jobs) {
          validateJob(job);
          if (this.inflight.has(job.id)) continue; // still printing; the server re-leased it
          const promise = this.receive(job, credentials)
            .catch((error) => {
              if (alive()) {
                this.state = 'blocked';
                this.error = error.message;
                this.stop();
              }
            })
            .finally(() => this.inflight.delete(job.id));
          this.inflight.set(job.id, promise);
          started += 1;
        }
        if (!started) await this.pause(250, generation);
      } catch (error) {
        if (!alive()) return;
        this.error = error.message;
        if ([401, 403].includes(error.status)) {
          this.state = 'revoked';
          this.stop();
          return;
        }
        this.state = 'reconnecting';
        const delay = Math.min(30000, this.retryMs * 2 ** Math.min(failures++, 4));
        await this.pause(delay + Math.floor(Math.random() * delay / 4), generation);
      }
    }
  }

  /** Local printer list, re-read at most every 30 s (listing Windows printers is not free). */
  async localPrinters() {
    if (typeof this.printers !== 'function') return null;
    if (this.inventory && Date.now() - this.inventory.at < INVENTORY_REFRESH_MS) return this.inventory.list;
    const list = (await this.printers()).slice(0, MAX_PRINTERS);
    this.inventory = { at: Date.now(), list };
    return list;
  }

  /**
   * Keep the server's copy of this PC's printers current: sent when it changes and every 10 min.
   * Returns a query suffix only for older servers that take the list on /jobs/next (max 50).
   */
  async syncInventory(credentials) {
    const list = await this.localPrinters();
    if (!list) return '';
    const legacy = () => `&printers=${encodeURIComponent(JSON.stringify(list.slice(0, 50)))}`;
    if (this.inventoryMode === 'query' && Date.now() < this.inventoryRetryAt) return legacy();
    const key = JSON.stringify(list);
    const sent = this.inventorySent;
    if (this.inventoryMode === 'post' && sent && sent.key === key && Date.now() - sent.at < INVENTORY_RESEND_MS) return '';
    if (Date.now() < this.inventoryRetryAt && this.inventoryMode === 'post') return '';
    try {
      const r = await this.call('/inventory', { method: 'POST', body: { printers: list }, credentials, timeout: 15000 });
      if (!r || r.ok !== true) throw new Error('Printer list was not accepted by the server');
      this.inventoryMode = 'post';
      this.inventorySent = { at: Date.now(), key };
      this.inventoryRetryAt = 0;
      return '';
    } catch (error) {
      if ([401, 403].includes(error.status)) throw error; // revoked: the loop stops
      if (error.status !== 404) {
        // Server busy or unreachable: printing must not wait for the printer list. Retry in 1 min.
        this.inventoryRetryAt = Date.now() + 60000;
        return '';
      }
      // Older server without POST /inventory: send the list with each poll; ask again in an hour.
      if (this.inventoryMode !== 'query' && list.length > 50) {
        this.log.warn(`print server takes only 50 printers; ${list.length - 50} cannot get phone orders until it is updated`);
      }
      this.inventoryMode = 'query';
      this.inventoryRetryAt = Date.now() + 3600000;
      return legacy();
    }
  }

  /**
   * The server sent a fresh device key. Save it first, use it after. If saving fails the old key
   * keeps working (the server accepts it until the new one is used) and a later poll offers a
   * new key again - a crash at any point can never lock this PC out.
   */
  renew(credentials, token) {
    if (credentials !== this.credentials) return;
    if (typeof token !== 'string' || !TOKEN.test(token) || token === credentials.device_token) return;
    const next = { ...credentials, device_token: token };
    try {
      atomicWrite(this.file, next);
    } catch (error) {
      this.log.warn('could not save the renewed print-server key; keeping the current one for now');
      return;
    }
    this.credentials = next;
    this.renewedAt = Date.now();
    this.log.info('print-server device key renewed');
  }

  pause(ms, generation) {
    return new Promise((resolve) => {
      const end = Date.now() + ms;
      const tick = () => {
        if (generation !== this.generation || Date.now() >= end) resolve();
        else setTimeout(tick, Math.min(100, end - Date.now())).unref();
      };
      tick();
    });
  }
}

module.exports = { DirectPrintClient, JobJournal, validateJob, normalizeServer };
