'use strict';
/**
 * HTTP API on http://localhost:2182 - drop-in for the previous agent (contract confirmed against
 * the live POS printService.js):
 *   GET  /me           -> { status: "success", ... }
 *   GET  /getPrinters  -> { status: "success", data: [{ printerName, ... }] }   (POS reads data[].printerName)
 *   POST /print        { printer, inv_no, data (HTML), dot, type }
 *   POST /openDrawer   { printer, request_id, reason, reference }
 * Plus the status page (/) and its admin API (/api/*), callable only by the page itself.
 */
const http = require('node:http');
const { PRODUCT, VERSION } = require('./env');
const config = require('./config');
const { renderStatusPage } = require('./statusPage');

const MAX_BODY = 25 * 1024 * 1024;
/** POS endpoints worth recording per site (the print-station POS polls getPrinters every 60 s). */
const POS_CALLS = {
  'GET /me': 'me',
  'GET /getprinters': 'list',
  'POST /print': 'print',
  'POST /opendrawer': 'drawer',
  'POST /open-drawer': 'drawer',
};

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

function originMatches(origin, patterns) {
  if (!origin) return false;
  return (patterns || []).some((p) => {
    const src = String(p)
      .trim()
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:\*$/, '(:\\d+)?')
      .replace(/\*/g, '[^/.]+(\\.[^/.]+)*');
    return new RegExp(`^${src}$`, 'i').test(origin);
  });
}

/** HTTP status for a failed job. 4xx = the POS will not auto-retry. */
function statusFor(reason) {
  switch (reason) {
    case 'printer_offline':
    case 'offline':
    case 'refused_no_fallback':
      return 503;
    // Data may already have reached the printer: a retry is what prints a ticket twice.
    case 'spool_timeout':
    case 'timeout':
    case 'reset':
      return 409;
    case 'expired':
      return 410;
    case 'dropped':
      return 429;
    case 'not_found':
      return 404;
    default:
      return 500;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    if (/^[\w%.-]+=/.test(text)) return Object.fromEntries(new URLSearchParams(text));
    throw new HttpError(400, 'Body is not valid JSON');
  }
}

function createHttpServer(app) {
  const port = () => config.get().port;
  const isOwnOrigin = (origin) =>
    !origin || origin === `http://localhost:${port()}` || origin === `http://127.0.0.1:${port()}` || origin === `http://[::1]:${port()}`;

  function send(req, res, status, body, extraHeaders) {
    const origin = req.headers.origin;
    const headers = Object.assign({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' }, extraHeaders || {});
    if (origin && !req.__admin) headers['Access-Control-Allow-Origin'] = origin;
    let payload = body;
    if (typeof body !== 'string' && !Buffer.isBuffer(body)) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (res.headersSent) return;
    res.writeHead(status, headers);
    res.end(payload);
  }

  function preflight(req, res, path) {
    const origin = req.headers.origin;
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin, Access-Control-Request-Headers, Access-Control-Request-Private-Network',
    };
    if (origin && (!path.startsWith('/api/') || isOwnOrigin(origin))) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Headers'] = req.headers['access-control-request-headers'] || 'Content-Type';
      // Chrome Private/Local Network Access: a public HTTPS site calling localhost.
      if (req.headers['access-control-request-private-network'] === 'true') headers['Access-Control-Allow-Private-Network'] = 'true';
    }
    res.writeHead(204, headers);
    res.end();
  }

  function requireAdmin(req) {
    req.__admin = true;
    if (!isOwnOrigin(req.headers.origin) || req.headers['x-agent-admin'] !== '1') {
      throw new HttpError(403, 'Only the agent status page can do this');
    }
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = (url.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    const method = req.method;

    if (method === 'OPTIONS') return preflight(req, res, path);

    // Which POS websites reach this agent, and how (diagnoses "no print station is online").
    const posCall = POS_CALLS[`${method} ${path}`];
    if (posCall && req.headers.origin && !isOwnOrigin(req.headers.origin)) app.noteSite(req.headers.origin, posCall);

    if (method === 'GET' && path === '/me') return send(req, res, 200, app.me());
    if (method === 'GET' && path === '/getprinters') {
      return send(req, res, 200, { status: 'success', ok: true, data: await app.printersForPos() });
    }
    if (method === 'GET' && (path === '/printers/status' || path === '/printerstatus')) {
      const origin = req.headers.origin || '';
      const trusted = !origin || isOwnOrigin(origin) || originMatches(origin, config.get().drawerOrigins);
      return send(req, res, 200, await app.printerHealth(trusted));
    }
    if (method === 'POST' && path === '/print') {
      const body = parseJson(await readBody(req));
      const { status, payload } = await app.print(body, { origin: req.headers.origin || '' });
      return send(req, res, status, payload);
    }
    if (method === 'POST' && (path === '/opendrawer' || path === '/open-drawer')) {
      const body = parseJson(await readBody(req));
      const origin = req.headers.origin || '';
      if (origin && !originMatches(origin, config.get().drawerOrigins)) {
        app.blockedOrigin(origin);
        return send(req, res, 403, {
          ok: false,
          status: 'error',
          message: 'This site is not allowed to open the cash drawer (allow it on the Print Agent status page)',
        });
      }
      const { status, payload } = await app.openDrawer(body);
      return send(req, res, status, payload);
    }
    if (method === 'GET' && path === '/__health') {
      req.__admin = true;
      return send(req, res, 200, { ok: true, pid: process.pid });
    }
    if (method === 'GET' && (path === '/' || path === '/status')) {
      req.__admin = true;
      return send(req, res, 200, renderStatusPage({ product: PRODUCT, version: VERSION }), {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:",
        'X-Frame-Options': 'DENY',
      });
    }
    if (method === 'GET' && path === '/api/status') {
      requireAdmin(req);
      return send(req, res, 200, await app.status());
    }
    if (method === 'POST' && path.startsWith('/api/')) {
      requireAdmin(req);
      if (path === '/api/direct-pair' || path === '/api/direct-disconnect') {
        const peer = req.socket.remoteAddress;
        const host = String(req.headers.host || '').toLowerCase();
        const validHost = [`localhost:${port()}`, `127.0.0.1:${port()}`, `[::1]:${port()}`];
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) || !validHost.includes(host)) {
          throw new HttpError(403, 'Direct printing can only be connected from the localhost status page on this PC');
        }
      }
      const out = await app.admin(path.slice(5), parseJson(await readBody(req)));
      return send(req, res, 200, Object.assign({ ok: true }, out || {}));
    }
    throw new HttpError(404, `Not found: ${method} ${url.pathname}`);
  }

  const handler = (req, res) => {
    route(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) app.log.error(`HTTP ${req.method} ${req.url}:`, error);
      send(req, res, status, Object.assign({ ok: false, status: 'error', message: error.message }, error.extra || {}));
    });
  };

  return {
    makeServer() {
      const server = http.createServer(handler);
      server.keepAliveTimeout = 5000;
      server.headersTimeout = 15000;
      server.requestTimeout = 60000;
      return server;
    },
  };
}

module.exports = { createHttpServer, HttpError, statusFor, originMatches };
