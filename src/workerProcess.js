'use strict';
/**
 * A supervised helper process with request/response messaging - the core of crash isolation.
 * Anything that can hang or crash (the HTML renderer, a Windows printer driver) runs in one of
 * these. A request that misses its deadline gets the whole process tree killed, and a fresh one
 * starts on the next request. The agent never waits on native code.
 *
 * The deadline starts when the request is handed to the process, not when it was queued: a busy
 * worker is not a stuck worker. Time spent waiting in the queue has its own optional limit
 * (queueTimeoutMs) that fails only that request and never restarts the process, so a rush can no
 * longer turn into a chain of restarts that fails every ticket in progress.
 */
const { spawn } = require('node:child_process');
const { roleCommand, killTree } = require('./env');

class WorkerError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

class WorkerProcess {
  /**
   * @param {object} o  { role, args, log, label, startTimeoutMs, maxConcurrent, idleMs }
   */
  constructor(o) {
    this.role = o.role;
    this.args = o.args || [];
    this.log = o.log;
    this.label = o.label || o.role;
    this.startTimeoutMs = o.startTimeoutMs || 30000;
    this.maxConcurrent = o.maxConcurrent || 1;
    this.idleMs = o.idleMs || 0;
    this.child = null;
    this.isReady = false;
    this.ready = null;
    this.pending = new Map();
    this.waiting = [];
    this.inflight = 0;
    this.seq = 0;
    this.idleTimer = null;
    this.crashTimes = [];
    this.stats = { starts: 0, crashes: 0, timeouts: 0, served: 0, lastError: null, readyInfo: null };
  }

  get pid() {
    return this.child ? this.child.pid : null;
  }

  get state() {
    if (!this.child) return 'stopped';
    return this.isReady ? 'ready' : 'starting';
  }

  /** Delay before restarting after repeated crashes. */
  backoffMs() {
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < 60000);
    return [0, 0, 1000, 2000, 5000, 10000][Math.min(this.crashTimes.length, 5)];
  }

  start() {
    if (this.child) return this.ready;
    const { command, args } = roleCommand(this.role, this.args);
    this.stats.starts += 1;
    this.isReady = false;

    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'advanced',
        windowsHide: true,
        env: Object.assign({}, process.env, { SPA_PARENT_PID: String(process.pid) }),
      });
    } catch (error) {
      this.stats.lastError = error.message;
      return Promise.reject(new WorkerError('spawn', `${this.label}: ${error.message}`));
    }
    this.child = child;

    const pipe = (stream, level) => {
      if (!stream) return;
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trimEnd();
          buf = buf.slice(i + 1);
          if (line) this.log.raw(level, `[${this.label}] ${line}`);
        }
      });
    };
    pipe(child.stdout, 'INFO');
    pipe(child.stderr, 'ERROR');

    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.log.error(`[${this.label}] did not start within ${this.startTimeoutMs}ms`);
        this.kill('start timeout');
        reject(new WorkerError('start_timeout', `${this.label} did not start`));
      }, this.startTimeoutMs);

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'ready') {
          clearTimeout(timer);
          this.isReady = true;
          this.stats.readyInfo = msg.info || null;
          resolve(msg.info || {});
        } else if (msg.t === 'fatal') {
          clearTimeout(timer);
          this.stats.lastError = msg.error || 'fatal';
          reject(new WorkerError('fatal', msg.error || `${this.label} failed to start`));
        } else if (msg.t === 'log') {
          this.log.raw(msg.level || 'INFO', `[${this.label}] ${msg.text}`);
        } else if (msg.t === 'res') {
          this.settle(msg.id, msg.ok ? null : new WorkerError(msg.kind || 'failed', msg.error), msg.data);
        }
      });

      child.on('error', (error) => {
        clearTimeout(timer);
        this.stats.lastError = error.message;
        reject(new WorkerError('spawn', error.message));
      });

      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = null;
          this.isReady = false;
        }
        if (!child.__expectedExit) {
          this.stats.crashes += 1;
          this.crashTimes.push(Date.now());
          this.log.warn(`[${this.label}] exited unexpectedly (code ${code}, signal ${signal || '-'})`);
        }
        reject(new WorkerError('crashed', `${this.label} exited`));
        for (const [id, p] of this.pending) {
          if (p.child === child) this.settle(id, new WorkerError('crashed', `${this.label} stopped while working`));
        }
        this.pump();
      });
    });
    this.ready.catch(() => {});
    return this.ready;
  }

  kill(reason) {
    const child = this.child;
    if (!child) return;
    child.__expectedExit = true;
    this.log.warn(`[${this.label}] restarting: ${reason}`);
    this.child = null;
    this.isReady = false;
    killTree(child.pid);
    for (const [id, p] of this.pending) {
      if (p.child === child) this.settle(id, new WorkerError('killed', `${this.label} restarted: ${reason}`));
    }
  }

  /** Graceful stop (recycling, idle shutdown). */
  stop() {
    const child = this.child;
    if (!child) return;
    child.__expectedExit = true;
    this.child = null;
    this.isReady = false;
    try {
      child.send({ t: 'exit' });
    } catch (e) {
      /* ignore */
    }
    setTimeout(() => killTree(child.pid), 3000).unref();
  }

  settle(id, error, data) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    this.inflight = Math.max(0, this.inflight - 1);
    if (error) {
      this.stats.lastError = error.message;
      p.reject(error);
    } else {
      this.stats.served += 1;
      p.resolve(data);
    }
    this.armIdle();
    setImmediate(() => this.pump());
  }

  armIdle() {
    if (!this.idleMs) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.inflight === 0 && this.waiting.length === 0 && this.child) {
        this.log.info(`[${this.label}] idle, stopping`);
        this.stop();
      }
    }, this.idleMs);
    this.idleTimer.unref();
  }

  /**
   * Rejects with WorkerError kinds:
   *   timeout | crashed | killed | start_timeout | fatal | spawn | failed | queue_timeout
   * timeoutMs counts from dispatch. opts.queueTimeoutMs: give up on this request alone (nothing is
   * restarted) if it could not even start within that time.
   */
  request(type, payload, timeoutMs, opts) {
    const queueTimeoutMs = Number(opts && opts.queueTimeoutMs) || 0;
    return new Promise((resolve, reject) => {
      const job = { type, payload, timeoutMs: timeoutMs || 15000, resolve, reject, queuedAt: Date.now(), queueTimer: null };
      if (queueTimeoutMs > 0) {
        job.queueTimer = setTimeout(() => {
          const i = this.waiting.indexOf(job);
          if (i < 0) return;
          this.waiting.splice(i, 1);
          reject(new WorkerError('queue_timeout', `${this.label} was busy: ${type} waited ${Date.now() - job.queuedAt}ms without starting`));
        }, queueTimeoutMs);
      }
      this.waiting.push(job);
      this.pump();
    });
  }

  pump() {
    while (this.inflight < this.maxConcurrent && this.waiting.length) {
      const job = this.waiting.shift();
      clearTimeout(job.queueTimer);
      this.inflight += 1;
      this.dispatch(job);
    }
  }

  async dispatch(job) {
    const fail = (error) => {
      this.inflight = Math.max(0, this.inflight - 1);
      job.reject(error);
      setImmediate(() => this.pump());
    };
    if (!this.child) {
      const wait = this.backoffMs();
      if (wait) await new Promise((r) => setTimeout(r, wait));
    }
    try {
      await this.start();
    } catch (error) {
      fail(error instanceof WorkerError ? error : new WorkerError('spawn', error.message));
      return;
    }
    const child = this.child;
    if (!child) {
      fail(new WorkerError('crashed', `${this.label} is not running`));
      return;
    }
    const id = ++this.seq;
    const timer = setTimeout(() => {
      if (!this.pending.has(id)) return;
      this.stats.timeouts += 1;
      this.settle(id, new WorkerError('timeout', `${this.label} did not finish ${job.type} in ${job.timeoutMs}ms`));
      // A worker that missed a deadline may be stuck inside native code: replace it.
      this.kill(`${job.type} timed out`);
    }, job.timeoutMs);
    this.pending.set(id, { resolve: job.resolve, reject: job.reject, timer, child });
    try {
      child.send({ t: 'req', id, type: job.type, payload: job.payload });
    } catch (error) {
      this.settle(id, new WorkerError('crashed', `${this.label}: ${error.message}`));
    }
  }

  info() {
    return {
      label: this.label,
      state: this.state,
      pid: this.pid,
      inflight: this.inflight,
      queued: this.waiting.length,
      maxConcurrent: this.maxConcurrent,
      starts: this.stats.starts,
      crashes: this.stats.crashes,
      timeouts: this.stats.timeouts,
      served: this.stats.served,
      lastError: this.stats.lastError,
      readyInfo: this.stats.readyInfo,
    };
  }
}

/** Child side: wire a handler map to the IPC channel. handlers[type](payload) -> data | Promise. */
function serveWorker(handlers, init) {
  const send = (msg) => {
    try {
      if (process.connected) process.send(msg);
    } catch (e) {
      /* parent gone */
    }
  };
  const log = {
    info: (...a) => send({ t: 'log', level: 'INFO', text: a.map(String).join(' ') }),
    warn: (...a) => send({ t: 'log', level: 'WARN', text: a.map(String).join(' ') }),
    error: (...a) => send({ t: 'log', level: 'ERROR', text: a.map((v) => (v && v.stack) || String(v)).join(' ') }),
  };

  // Parent died or closed the channel: never linger as an orphan.
  process.on('disconnect', () => process.exit(0));
  process.on('uncaughtException', (error) => {
    log.error('uncaught', error);
    setTimeout(() => process.exit(1), 50);
  });
  process.on('unhandledRejection', (error) => log.error('unhandled rejection', error));

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'exit') {
      try {
        if (handlers.__shutdown) await handlers.__shutdown();
      } catch (e) {
        /* ignore */
      }
      process.exit(0);
    }
    if (msg.t !== 'req') return;
    const fn = handlers[msg.type];
    if (!fn) {
      send({ t: 'res', id: msg.id, ok: false, kind: 'failed', error: `unknown request ${msg.type}` });
      return;
    }
    try {
      const data = await fn(msg.payload, log);
      send({ t: 'res', id: msg.id, ok: true, data });
    } catch (error) {
      send({
        t: 'res',
        id: msg.id,
        ok: false,
        kind: (error && error.kind) || 'failed',
        error: (error && error.message) || String(error),
      });
    }
  });

  Promise.resolve()
    .then(() => (init ? init(log) : {}))
    .then((info) => send({ t: 'ready', info: info || {} }))
    .catch((error) => {
      send({ t: 'fatal', error: (error && error.message) || String(error) });
      setTimeout(() => process.exit(1), 100);
    });

  return log;
}

module.exports = { WorkerProcess, WorkerError, serveWorker };
