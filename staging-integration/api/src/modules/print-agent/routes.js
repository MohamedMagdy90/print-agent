"use strict";
// Direct printing is enabled explicitly per deployment. No migrations or writes to tenant sales data.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { Router, json } = require("express");
const { rateLimit } = require("express-rate-limit");
const { CONFIG } = require("../../config");
const { getMySqlPromiseConnection } = require("../../config/mysql.db");
const { isLoggedIn, isAuthenticated } = require("../../middlewares/auth.middleware");
const { requirePermission } = require("../../lib/permissions");

const ROOT = path.resolve(__dirname, "../../..");
function httpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
      ? url.origin
      : null;
  } catch (e) {
    return null;
  }
}
const SERVER_ORIGIN = httpsOrigin(process.env.DIRECT_PRINT_ORIGIN || CONFIG.FRONTEND_DOMAIN);
const ENABLED = process.env.DIRECT_PRINT_ENABLED === "true" && Boolean(SERVER_ORIGIN);
// Existing installations retain their device pairing records when this module is upgraded.
const DIR = path.resolve(process.env.DIRECT_PRINT_DATA_DIR || path.join(ROOT, "var", "direct-print"));
const ALLOWED_DBS = process.env.DIRECT_PRINT_ALLOWED_DATABASES
  ? new Set(process.env.DIRECT_PRINT_ALLOWED_DATABASES.split(",").map((s) => s.trim()).filter(Boolean))
  : null;
const LEGACY_TOKENS = process.env.DIRECT_PRINT_ACCEPT_LEGACY_TOKENS === "true";
// "Download Print Agent" in Print Settings. Default: GitHub's latest stable release (pre-releases
// are skipped), so the button never goes stale. Set DIRECT_PRINT_DOWNLOAD_URL only to pin a test build.
const LATEST_DOWNLOAD = "https://github.com/MohamedMagdy90/print-agent/releases/latest/download/SoftwariPrintAgentSetup.zip";
const DOWNLOAD_URL = (() => {
  if (!process.env.DIRECT_PRINT_DOWNLOAD_URL) return LATEST_DOWNLOAD;
  try {
    const url = new URL(process.env.DIRECT_PRINT_DOWNLOAD_URL);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : LATEST_DOWNLOAD;
  } catch (e) {
    return LATEST_DOWNLOAD;
  }
})();
const TTL = 120000;
// Capacity: tickets still waiting/printing per till (a full dinner rush on 50 printers is far
// below this), finished history kept for status/follow-up, printers per paired PC.
const MAX_PENDING = 500;
const MAX_HISTORY = 1000;
const MAX_PRINTERS = 500;
const MAX_BATCH_TICKETS = 100;
const MAX_LEASE = 10;
// Device keys are valid 90 days. From day 45 every poll offers a fresh key; the current key keeps
// working until the agent uses the new one, then for GRACE_MS more (requests already on the way).
const RENEW_AFTER_S = 45 * 86400;
const GRACE_MS = 10 * 60 * 1000;
const ONLINE_MS = 45000;
const DEVICE = /^[a-zA-Z0-9_-]{8,128}$/;
const RESULTS = new Set(["printed", "failed", "uncertain", "expired"]);
const digest = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const hashCode = (v) => crypto.createHmac("sha256", CONFIG.JWT_SECRET).update(String(v)).digest("hex");
const opaque = () => crypto.randomBytes(24).toString("hex");
const fail = (status, message) => Object.assign(new Error(message), { status });
let accounts = { at: 0, names: new Set() };

function file(kind, id) {
  return path.join(DIR, `${kind}-${digest(id)}.json`);
}
function read(kind, id, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file(kind, id), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw fail(503, "Direct-print storage could not be read; nothing was printed.");
  }
}
function write(kind, id, data) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const target = file(kind, id);
  const temp = target + ".tmp";
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, target);
}
function scopeOf(db, till) {
  return `${db}:${till}`;
}
function cleanPrinters(list) {
  return Array.isArray(list)
    ? list.slice(0, MAX_PRINTERS).map((p) => String(typeof p === "string" ? p : p?.printerName || "").trim().slice(0, 255)).filter(Boolean)
    : [];
}
/** Read-modify-write on the CURRENT device record (all sync, so nothing interleaves). */
function updateDevice(id, change) {
  const current = read("device", id);
  if (!current) return null;
  change(current);
  write("device", id, current);
  return current;
}
function issueToken(device_id) {
  return jwt.sign(
    { purpose: "print-agent", device: device_id, nonce: crypto.randomBytes(32).toString("base64url") },
    CONFIG.JWT_SECRET,
    { expiresIn: "90d", issuer: "softwari-print", audience: SERVER_ORIGIN }
  );
}
const isOnline = (device) => Boolean(device && device.last_seen && Date.now() - device.last_seen < ONLINE_MS);
async function scopeFor(req) {
  const u = req.user || {};
  const till = Number(u.posLicense);
  const db = u.userDb;
  if (!Number.isSafeInteger(till) || till < 1 || typeof db !== "string" || !/^pos_[a-z0-9.-]+_db$/i.test(db)) {
    throw fail(403, "No till is selected for this session.");
  }
  if (Date.now() - accounts.at > 30000) {
    const c = await getMySqlPromiseConnection();
    try {
      const [rows] = await c.query("SELECT database_name FROM tenant_accounts WHERE database_name IS NOT NULL");
      accounts = { at: Date.now(), names: new Set(rows.map((r) => r.database_name)) };
    } finally {
      c.release();
    }
  }
  if (!accounts.names.has(db) || (ALLOWED_DBS && !ALLOWED_DBS.has(db))) {
    throw fail(403, "This business is not enabled for direct printing on this deployment.");
  }
  const c = await getMySqlPromiseConnection(db);
  try {
    const [rows] = await c.query(
      "SELECT id, name FROM pos_license WHERE id = ? AND COALESCE(is_active, 1) = 1 LIMIT 1",
      [till]
    );
    if (!rows.length) throw fail(403, "This till is not active.");
    const tenant = db.slice(4, -3);
    return {
      key: scopeOf(db, till),
      db,
      till,
      room: `${till}${tenant}`,
      label: rows[0].name || `Till ${till}`
    };
  } finally {
    c.release();
  }
}
function queue(key) {
  const data = read("queue", key, { jobs: [] });
  if (!Array.isArray(data.jobs)) throw fail(503, "Direct-print queue is invalid.");
  const now = Date.now();
  data.jobs = data.jobs.filter((j) => now - j.expires_at < 86400000);
  for (const j of data.jobs) {
    if (!j.result && j.expires_at <= now) {
      j.result = { status: j.leased_at ? "uncertain" : "expired", reason: "expired" };
      delete j.payload;
    }
  }
  // Finished tickets are history only: keep the newest MAX_HISTORY, never drop a pending one.
  const finished = data.jobs.reduce((n, j) => n + (j.result ? 1 : 0), 0);
  if (finished > MAX_HISTORY) {
    let drop = finished - MAX_HISTORY;
    data.jobs = data.jobs.filter((j) => !(j.result && drop-- > 0));
  }
  return data;
}
function deviceOfScope(key) {
  const selected = read("scope", key);
  if (!selected) return null;
  const device = read("device", selected.device_id);
  return device && !device.revoked && device.key === key ? device : null;
}
function summary(key) {
  const device = deviceOfScope(key);
  const q = queue(key);
  return {
    paired: Boolean(device),
    online: isOnline(device),
    device_id: device?.device_id || null,
    label: device?.label || null,
    room: device?.room || null,
    last_seen: device?.last_seen || null,
    printers: device?.printers || [],
    pending: q.jobs.filter((j) => !j.result).length,
    recent: q.jobs.slice(-12).reverse().map((j) => ({
      id: j.id,
      name: j.name,
      printer: j.printer,
      status: j.result?.status || (j.leased_at ? "printing" : "queued"),
      reason: j.result?.reason || null,
      at: j.created_at
    }))
  };
}
const endpoint = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const router = Router();
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!ENABLED || req.headers.host?.toLowerCase() !== new URL(SERVER_ORIGIN).host.toLowerCase()) {
    return res.status(404).json({ ok: false, message: "Direct printing is not enabled on this deployment." });
  }
  next();
});
router.use(json({ limit: "8mb" }));
const auth = [isLoggedIn, isAuthenticated];
const manage = requirePermission(["org.till.manage", "enable_settings"]);

router.get("/status", ...auth, endpoint(async (req, res) => {
  const scope = await scopeFor(req);
  res.json({ ok: true, server_url: SERVER_ORIGIN, download_url: DOWNLOAD_URL, ...summary(scope.key) });
}));

router.post("/pairing-code", ...auth, manage, endpoint(async (req, res) => {
  const scope = await scopeFor(req);
  const now = Date.now();
  const old = read("code-scope", scope.key);
  if (old && now - old.at < 10000) throw fail(429, "Wait before creating another pairing code.");
  if (old) {
    const prev = read("code", old.hash);
    if (prev) {
      prev.used = true;
      write("code", old.hash, prev);
    }
  }
  let code;
  let hash;
  do {
    code = String(crypto.randomInt(10000000, 100000000));
    hash = hashCode(code);
  } while (read("code", hash));
  write("code", hash, { ...scope, expires: now + 300000, used: false });
  write("code-scope", scope.key, { hash, at: now });
  res.json({ ok: true, code, expires_at: now + 300000, label: scope.label });
}));

router.post("/pair", rateLimit({
  windowMs: 600000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: "Too many pairing attempts. Try again later." }
}), endpoint(async (req, res) => {
  const b = req.body || {};
  if (typeof b.code !== "string" || !/^\d{8}$/.test(b.code) || typeof b.installation_id !== "string" || !DEVICE.test(b.installation_id)) {
    throw fail(400, "Invalid pairing code or installation.");
  }
  const hash = hashCode(b.code);
  const grant = read("code", hash);
  if (!grant || grant.used || grant.expires <= Date.now()) throw fail(403, "Pairing code expired or already used.");
  // No awaits in this block: code consumption, replacement and scope selection are serial.
  grant.used = true;
  write("code", hash, grant);
  const old = deviceOfScope(grant.key);
  if (old) {
    old.revoked = true;
    write("device", old.device_id, old);
  }
  const device_id = opaque();
  const token = issueToken(device_id);
  const device = {
    device_id,
    token_hash: digest(token),
    key: grant.key,
    db: grant.db,
    till: grant.till,
    room: grant.room,
    label: grant.label,
    installation: digest(b.installation_id),
    printers: cleanPrinters(b.printers),
    last_seen: 0,
    paired_at: Date.now(),
    revoked: false
  };
  write("device", device_id, device);
  write("scope", grant.key, { device_id });
  res.json({ ok: true, device_id, device_token: token, label: grant.label, room: grant.room });
}));

router.post("/revoke", ...auth, manage, endpoint(async (req, res) => {
  const scope = await scopeFor(req);
  const device = deviceOfScope(scope.key);
  if (device) {
    device.revoked = true;
    write("device", device.device_id, device);
  }
  res.json({ ok: true });
}));

router.post("/jobs", ...auth, endpoint(async (req, res) => {
  const scope = await scopeFor(req);
  const b = req.body || {};
  const device = deviceOfScope(scope.key);
  if (!device || b.device_id !== device.device_id) {
    throw fail(409, "Print station changed. Check Print Settings before reprinting.");
  }
  if (typeof b.request_id !== "string" || !DEVICE.test(b.request_id) || !Array.isArray(b.tickets) || !b.tickets.length || b.tickets.length > MAX_BATCH_TICKETS) {
    throw fail(400, "Invalid ticket batch.");
  }
  const now = Date.now();
  const tickets = b.tickets.map((p) => {
    if (!p || typeof p.printer !== "string" || !p.printer.trim() || p.printer.length > 255 || typeof p.data !== "string" || !p.data || Buffer.byteLength(p.data) > 256 * 1024 || !["html", "text"].includes(p.type || "html")) {
      throw fail(400, "Invalid prepared ticket.");
    }
    if (!device.printers.some((n) => n.toLowerCase() === p.printer.trim().toLowerCase())) {
      throw fail(409, `Printer is not installed on the paired PC: ${p.printer}`);
    }
    return {
      printer: p.printer.trim(),
      data: p.data,
      inv_no: String(p.inv_no || "ticket").slice(0, 120),
      type: p.type || "html",
      dot: p.dot === true
    };
  });
  const q = queue(scope.key);
  const accepted = [];
  // Only tickets still waiting count: finished history never blocks printing. Reaching this
  // means the print PC has not taken tickets for a while (it is off or disconnected).
  const pending = q.jobs.filter((j) => !j.result);
  if (
    pending.length + tickets.length > MAX_PENDING ||
    pending.reduce((n, j) => n + (j.payload ? Buffer.byteLength(j.payload.data) : 0), 0) + tickets.reduce((n, p) => n + Buffer.byteLength(p.data), 0) > 16 * 1024 * 1024
  ) {
    throw fail(429, "The print station PC is not taking tickets. Check that it is on and connected before printing again.");
  }
  for (let i = 0; i < tickets.length; i++) {
    const id = digest(`${scope.key}:${b.request_id}:${i}`);
    const payload = tickets[i];
    const content_hash = digest(JSON.stringify(payload));
    const old = q.jobs.find((j) => j.id === id);
    if (old && old.device_id !== device.device_id) {
      throw fail(409, "This ticket belongs to the previous print station. Check job history before reprinting.");
    }
    if (old && old.content_hash !== content_hash) {
      throw fail(409, "This print request ID was already used for different content.");
    }
    if (!old) {
      q.jobs.push({
        id,
        device_id: device.device_id,
        content_hash,
        created_at: now,
        expires_at: now + TTL,
        payload,
        printer: payload.printer,
        name: payload.inv_no,
        result: null
      });
    }
    accepted.push(id);
  }
  write("queue", scope.key, q);
  // online=false: the PC has not checked in for 45 s; the phone warns that these tickets print only
  // if it reconnects before they expire (2 minutes).
  res.status(202).json({ ok: true, queued: true, jobs: accepted, online: isOnline(device), expires_in: TTL });
}));

// Final state of tickets this till sent (the phone follows up on its own tickets).
router.post("/jobs/results", ...auth, endpoint(async (req, res) => {
  const scope = await scopeFor(req);
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))) {
    throw fail(400, "Invalid ticket list.");
  }
  const wanted = new Set(ids);
  const device = deviceOfScope(scope.key);
  const jobs = queue(scope.key)
    .jobs.filter((j) => wanted.has(j.id))
    .map((j) => ({
      id: j.id,
      name: j.name,
      printer: j.printer,
      status: j.result?.status || (j.leased_at ? "printing" : "queued"),
      reason: j.result?.reason || null
    }));
  res.json({ ok: true, online: isOnline(device), jobs });
}));

function authenticateDevice(req, res, next) {
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer /, "");
    let claims;
    try {
      claims = jwt.verify(token, CONFIG.JWT_SECRET, { issuer: "softwari-print", audience: SERVER_ORIGIN });
    } catch (error) {
      if (!LEGACY_TOKENS) throw error;
      claims = jwt.verify(token, CONFIG.JWT_SECRET, { issuer: "softwari-staging-print" });
    }
    if (!["print-agent", ...(LEGACY_TOKENS ? ["staging-print-agent"] : [])].includes(claims.purpose) || !DEVICE.test(claims.device || "")) {
      throw new Error("bad device");
    }
    let device = read("device", claims.device);
    const selected = device && deviceOfScope(device.key);
    if (!device || device.revoked || !selected || selected.device_id !== device.device_id) {
      throw new Error("revoked");
    }
    const hash = digest(token);
    const now = Date.now();
    if (hash === device.token_hash) {
      req.renewDue = !device.pending_hash || now - (device.pending_at || 0) > GRACE_MS
        ? now / 1000 - (Number(claims.iat) || 0) > RENEW_AFTER_S
        : false;
    } else if (device.pending_hash && hash === device.pending_hash) {
      // First use of the renewed key: it becomes the key; the old one keeps working briefly.
      device = updateDevice(device.device_id, (d) => {
        d.previous_hash = d.token_hash;
        d.previous_until = now + GRACE_MS;
        d.token_hash = d.pending_hash;
        d.renewed_at = now;
        delete d.pending_hash;
        delete d.pending_at;
      });
    } else if (!(device.previous_hash && hash === device.previous_hash && now < (device.previous_until || 0))) {
      throw new Error("revoked");
    }
    req.printDevice = device;
    next();
  } catch (e) {
    res.status(e.status === 503 ? 503 : 401).json({ ok: false, message: "Device pairing invalid or revoked." });
  }
}

// Printer list of the paired PC (sent when it changes and every 10 minutes; up to 500 printers).
router.post("/inventory", authenticateDevice, endpoint(async (req, res) => {
  const list = req.body?.printers;
  if (!Array.isArray(list) || list.length > MAX_PRINTERS) throw fail(400, "Invalid printer inventory.");
  updateDevice(req.printDevice.device_id, (d) => {
    d.printers = cleanPrinters(list);
    d.last_seen = Date.now();
  });
  res.json({ ok: true, printers: Math.min(list.length, MAX_PRINTERS) });
}));

router.get("/jobs/next", authenticateDevice, endpoint(async (req, res) => {
  const device = req.printDevice;
  let printers = null;
  if (typeof req.query.printers === "string") {
    try {
      printers = cleanPrinters(JSON.parse(req.query.printers));
    } catch (e) {
      throw fail(400, "Invalid printer inventory.");
    }
  }
  // Older agents omit max and read only `job`; newer ones take up to MAX_LEASE per answer.
  const max = req.query.max === undefined ? 1 : Math.min(MAX_LEASE, Math.max(1, Number.parseInt(req.query.max, 10) || 1));
  let renew_token;
  if (req.renewDue) renew_token = issueToken(device.device_id);
  updateDevice(device.device_id, (d) => {
    d.last_seen = Date.now();
    if (printers) d.printers = printers;
    if (renew_token) {
      d.pending_hash = digest(renew_token);
      d.pending_at = Date.now();
    }
  });
  const extra = renew_token ? { renew_token } : {};
  const end = Date.now() + Math.min(20, Math.max(0, Number(req.query.wait) || 0)) * 1000;
  do {
    const current = read("device", device.device_id);
    if (!current || current.revoked || deviceOfScope(device.key)?.device_id !== device.device_id) {
      throw fail(401, "Device pairing was revoked.");
    }
    const q = queue(device.key);
    const now = Date.now();
    const leased = [];
    for (const j of q.jobs) {
      if (leased.length >= max) break;
      if (j.device_id === device.device_id && !j.result && (!j.leased_at || now - j.leased_at >= 30000)) {
        j.leased_at = now;
        leased.push({ id: j.id, created_at: j.created_at, expires_at: j.expires_at, payload: j.payload });
      }
    }
    if (leased.length) {
      write("queue", device.key, q);
      return res.json(req.query.max === undefined ? { job: leased[0], ...extra } : { job: leased[0], jobs: leased, ...extra });
    }
    // A fresh key is answered at once, so it is never lost in a long poll the agent gave up on.
    if (renew_token || now >= end || res.destroyed) break;
    await new Promise((r) => setTimeout(r, 500));
  } while (!res.destroyed);
  if (!res.destroyed) res.json(req.query.max === undefined ? { job: null, ...extra } : { job: null, jobs: [], ...extra });
}));

router.post("/jobs/:id/result", authenticateDevice, endpoint(async (req, res) => {
  const device = req.printDevice;
  const q = queue(device.key);
  const b = req.body || {};
  const job = q.jobs.find((j) => j.id === req.params.id && j.device_id === device.device_id);
  if (!job) throw fail(404, "Ticket not found for this device.");
  if (!RESULTS.has(b.status)) throw fail(400, "Invalid print result.");
  if (!job.result || job.result.reason === "expired") {
    job.result = {
      status: b.status,
      reason: String(b.reason || "").slice(0, 80),
      message: String(b.message || "").slice(0, 250)
    };
  }
  delete job.payload;
  write("queue", device.key, q);
  res.json({ ok: true });
}));

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || 503;
  if (status >= 500) console.error("[direct-print]", error.code || error.name);
  res.status(status).json({
    ok: false,
    message: error.status ? error.message : "Direct-print service temporarily unavailable. No browser fallback was attempted."
  });
});

module.exports = router;
module.exports.blocksLegacyRoom = (room) => {
  if (!ENABLED) return false;
  const match = /^(\d+)(.+)$/.exec(String(room || ""));
  if (!match) return false;
  return Boolean(deviceOfScope(scopeOf(`pos_${match[2]}_db`, Number(match[1]))));
};
