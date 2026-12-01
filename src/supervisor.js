'use strict';
/**
 * Supervisor - the process Windows starts at logon (and re-checks every minute). Tiny and
 * dependency-free so it practically cannot fail. Its only job is keeping the agent alive:
 *   - restarts it when it exits or crashes (short backoff if it crash-loops)
 *   - restarts it when its heartbeat stops (frozen) or its memory passes a limit
 *   - one instance per PC (the control port is the lock)
 *   - everything it starts dies with it (Windows Job Object), so restarts are always clean
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const { roleCommand, killTree, IS_WIN, VERSION, PRODUCT } = require('./env');
const { createLogger } = require('./log');
const config = require('./config');

const HEARTBEAT_TIMEOUT_MS = 20000;
const START_GRACE_MS = 30000;
const MEMORY_LIMIT = 900 * 1024 * 1024;
const EXIT_RESTART = 75;

function run() {
  const log = createLogger('supervisor', { echo: Boolean(process.stdout && process.stdout.isTTY) });
  const cfg = config.load(log);
  const startedAt = Date.now();
  const state = { pid: process.pid, startedAt, agentPid: null, agentStartedAt: 0, restarts: 0, lastExit: null, lastBeat: 0, rss: 0, bound: false };
  let child = null;
  let stopping = false;
  let restartTimer = null;
  const crashTimes = [];

  process.on('uncaughtException', (error) => log.error('supervisor uncaught exception:', error));
  process.on('unhandledRejection', (error) => log.error('supervisor unhandled rejection:', error));

  function backoff(code) {
    if (code === EXIT_RESTART) return 300;
    const now = Date.now();
    crashTimes.push(now);
    while (crashTimes.length && now - crashTimes[0] > 60000) crashTimes.shift();
    return [500, 1000, 2000, 5000, 10000, 30000][Math.min(crashTimes.length - 1, 5)];
  }

  function sendInfo() {
    if (!child || !child.connected) return;
    try {
      child.send({ t: 'supervisor', info: { pid: process.pid, restarts: state.restarts, startedAt } });
    } catch (e) {
      /* ignore */
    }
  }

  function scheduleRestart(code) {
    clearTimeout(restartTimer);
    state.restarts += 1;
    restartTimer = setTimeout(startAgent, backoff(code));
  }

  function startAgent() {
    if (stopping || child) return;
    const { command, args } = roleCommand('agent');
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
        env: Object.assign({}, process.env, { SPA_SUPERVISED: '1' }),
      });
    } catch (error) {
      log.error('could not start agent:', error.message);
      scheduleRestart(1);
      return;
    }
    state.agentPid = child.pid;
    state.agentStartedAt = Date.now();
    state.lastBeat = Date.now();
    log.info(`agent started (pid ${child.pid})`);

    const pipe = (stream, level) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trimEnd();
          buf = buf.slice(i + 1);
          if (line) log.raw(level, `[agent] ${line}`);
        }
        if (buf.length > 8192) {
          log.raw(level, `[agent] ${buf}`);
          buf = '';
        }
      });
    };
    pipe(child.stdout, 'INFO');
    pipe(child.stderr, 'ERROR');

    const me = child;
    me.on('message', (msg) => {
      if (!msg || msg.t !== 'hb') return;
      state.lastBeat = Date.now();
      state.rss = msg.rss || 0;
      state.bound = Boolean(msg.bound);
    });
    me.on('error', (error) => log.error('agent process error:', error.message));
    me.on('exit', (code, signal) => {
      if (child === me) child = null;
      state.agentPid = null;
      state.lastExit = { code, signal, at: Date.now() };
      if (stopping) return;
      if (code === EXIT_RESTART) log.info('agent asked for a restart');
      else log.warn(`agent exited (code ${code}, signal ${signal || '-'}); restarting`);
      scheduleRestart(code);
    });
    setTimeout(sendInfo, 1000);
  }

  // Watchdog: frozen or bloated agent.
  setInterval(() => {
    if (!child) return;
    const age = Date.now() - state.agentStartedAt;
    if (age > START_GRACE_MS && Date.now() - state.lastBeat > HEARTBEAT_TIMEOUT_MS) {
      log.error(`agent unresponsive for ${Math.round((Date.now() - state.lastBeat) / 1000)}s; killing it`);
      killTree(child.pid);
      return;
    }
    if (state.rss > MEMORY_LIMIT) {
      const mb = Math.round(state.rss / 1048576);
      state.rss = 0;
      log.warn(`restarting agent: memory ${mb} MB over limit`);
      const pid = child.pid;
      try {
        child.send({ t: 'shutdown' });
      } catch (e) {
        /* ignore */
      }
      setTimeout(() => {
        if (state.agentPid === pid) killTree(pid);
      }, 6000);
    }
    if (age > 5000 && age < 8000) sendInfo();
  }, 2000);

  function stopAll() {
    stopping = true;
    if (!child) process.exit(0);
    try {
      child.send({ t: 'shutdown' });
    } catch (e) {
      /* ignore */
    }
    const pid = child.pid;
    setTimeout(() => {
      killTree(pid);
      process.exit(0);
    }, 3000);
  }
  process.on('SIGINT', stopAll);
  process.on('SIGTERM', stopAll);

  // Single instance + tiny status endpoint for support tools.
  const control = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ product: PRODUCT, version: VERSION, role: 'supervisor', supervisor: state, uptimeMs: Date.now() - startedAt, agentAlive: Boolean(child) }));
  });
  control.on('error', (error) => {
    if (error.code === 'EADDRINUSE') process.exit(0); // another supervisor already runs on this PC
    log.error('control port error:', error.message);
  });
  control.listen(cfg.controlPort, '127.0.0.1', () => {
    if (IS_WIN && !require('./win/jobObject').killChildrenWithMe()) {
      log.warn('job object unavailable; child processes are stopped individually');
    }
    log.info(`${PRODUCT} ${VERSION} supervisor started (pid ${process.pid})`);
    startAgent();
  });
}

module.exports = { run };
