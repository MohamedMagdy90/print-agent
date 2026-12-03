"use strict";
// Run with SPA_API_DEPS=<staging api directory> node test-api.js. No real DB or credentials.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const os = require("node:os");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const deps = createRequire(path.join(process.env.SPA_API_DEPS, "package.json"));
const express = deps("express");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "spa-api-test-"));
const apiRoot = "/isolated/customer-pos/api";
const serverOrigin = "https://pos.example.com";
const dataRoot = apiRoot + "/var/direct-print";
process.env.DIRECT_PRINT_ENABLED = "true";
process.env.DIRECT_PRINT_ORIGIN = serverOrigin;
process.env.DIRECT_PRINT_DATA_DIR = dataRoot;
process.env.DIRECT_PRINT_ALLOWED_DATABASES =
  "pos_staging-erp.softwari.com_db,pos_stg-other_db,pos_live-customer.softwari.com_db";
process.env.DIRECT_PRINT_DOWNLOAD_URL =
  "https://downloads.example.com/SoftwariPrintAgentSetup.zip";
process.env.DIRECT_PRINT_ACCEPT_LEGACY_TOKENS = "false";

const redirectPath = (p) =>
  typeof p === "string" && p.startsWith(dataRoot)
    ? temp + p.slice(dataRoot.length)
    : p;
const fakeFs = new Proxy(fs, {
  get(target, key) {
    if (["readFileSync", "writeFileSync", "mkdirSync", "openSync"].includes(key)) {
      return (p, ...args) => target[key](redirectPath(p), ...args);
    }
    if (key === "renameSync") {
      return (a, b) => fs.renameSync(redirectPath(a), redirectPath(b));
    }
    return target[key];
  }
});
const auth = (req, res, next) => {
  const token = req.headers.authorization;
  if (!token?.startsWith("Session ")) return res.status(401).json({ ok: false });
  req.user = {
    userDb:
      token === "Session other"
        ? "pos_stg-other_db"
        : token === "Session live"
          ? "pos_live-customer.softwari.com_db"
          : "pos_staging-erp.softwari.com_db",
    posLicense: 1,
    userId: 1
  };
  next();
};
const db = async () => ({
  release() {},
  async query(sql) {
    return sql.includes("tenant_accounts")
      ? [[
          { database_name: "pos_staging-erp.softwari.com_db" },
          { database_name: "pos_stg-other_db" },
          { database_name: "pos_live-customer.softwari.com_db" }
        ]]
      : [[{ id: 1, name: "Test till" }]];
  }
});
const moduleObject = { exports: {} };
const source = fs.readFileSync(
  path.join(__dirname, "api/src/modules/print-agent/routes.js"),
  "utf8"
);
const requireModule = (name) => {
  if (name === "node:fs") return fakeFs;
  if (name === "../../config") {
    return {
      CONFIG: {
        FRONTEND_DOMAIN: "https://staging-pos.softwari.com",
        DATABASE_NAME: "stg_softwaripos",
        JWT_SECRET: "isolated-test-secret-not-a-real-signing-key"
      }
    };
  }
  if (name === "../../config/mysql.db") {
    return { getMySqlPromiseConnection: db };
  }
  if (name === "../../middlewares/auth.middleware") {
    return {
      isLoggedIn: auth,
      isAuthenticated: (req, res, next) => next()
    };
  }
  if (name === "../../lib/permissions") {
    return {
      requirePermission: () => (req, res, next) =>
        req.headers["x-manage"] === "1"
          ? next()
          : res.status(403).json({ ok: false })
    };
  }
  return name.startsWith("node:") ? require(name) : deps(name);
};
vm.runInThisContext(
  "(function(require,module,exports,__dirname){" + source + "\n})"
)(
  requireModule,
  moduleObject,
  moduleObject.exports,
  apiRoot + "/src/modules/print-agent"
);
const app = express();
app.use("/api/v1/print-agent", moduleObject.exports);
let server, checks = 0;
function check(name, value) {
  assert(value, name);
  checks++;
  console.log("PASS " + name);
}

(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));

  const request = (suffix, body, token = "Session manager", extra = {}) =>
    new Promise((resolve, reject) => {
      const req = require("node:http").request(
        {
          hostname: "127.0.0.1",
          port: server.address().port,
          path: `/api/v1/print-agent${suffix}`,
          method: body ? "POST" : "GET",
          headers: {
            Host: "pos.example.com",
            Authorization: token,
            "Content-Type": "application/json",
            ...extra
          }
        },
        (res) => {
          let text = "";
          res.on("data", (c) => {
            text += c;
          });
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode, body: JSON.parse(text) });
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });

  check(
    "unauthenticated status rejected",
    (await request("/status", null, "")).status === 401
  );
  check(
    "registered customer database enabled by deployment configuration",
    (await request("/status", null, "Session live")).status === 200
  );
  check(
    "wrong deployment host rejected",
    (await request("/status", null, "Session manager", {
      Host: "wrong.example.com"
    })).status === 404
  );
  check(
    "pairing requires settings permission",
    (await request("/pairing-code", {})).status === 403
  );
  const grant = await request("/pairing-code", {}, "Session manager", {
    "X-Manage": "1"
  });
  check(
    "manager gets single-use 8-digit code",
    grant.status === 200 && /^\d{8}$/.test(grant.body.code)
  );
  const pair = await request(
    "/pair",
    {
      code: grant.body.code,
      installation_id: "test_installation_123",
      printers: [{ printerName: "Kitchen" }]
    },
    ""
  );
  check(
    "pair returns scoped device token",
    pair.status === 200 && pair.body.room === "1staging-erp.softwari.com"
  );
  check(
    "code cannot be reused",
    (
      await request(
        "/pair",
        {
          code: grant.body.code,
          installation_id: "test_installation_234"
        },
        ""
      )
    ).status === 403
  );
  const bearer = "Bearer " + pair.body.device_token;
  check(
    "device token cannot submit cashier jobs",
    (await request("/jobs", {}, bearer)).status === 401
  );
  const batch = {
    request_id: "test_request_123456",
    device_id: pair.body.device_id,
    tickets: [
      {
        printer: "Kitchen",
        data: "KOT test",
        type: "text",
        inv_no: "KOT TEST"
      }
    ]
  };
  const added = await request("/jobs", batch);
  check("session submits prepared batch", added.status === 202);
  check(
    "retry is idempotent",
    JSON.stringify((await request("/jobs", batch)).body.jobs) ===
      JSON.stringify(added.body.jobs)
  );
  check(
    "another tenant cannot submit to this device",
    (await request("/jobs", batch, "Session other")).status === 409
  );
  const polled = await request("/jobs/next?wait=0", null, bearer);
  check(
    "device receives prepared ticket",
    polled.body.job?.payload.data === "KOT test"
  );
  check(
    "lease prevents immediate redelivery",
    (await request("/jobs/next?wait=0", null, bearer)).body.job === null
  );
  check(
    "paired till blocks legacy socket path",
    moduleObject.exports.blocksLegacyRoom("1staging-erp.softwari.com")
  );
  check(
    "unpaired till keeps legacy socket path",
    !moduleObject.exports.blocksLegacyRoom("2staging-erp.softwari.com")
  );
  check(
    "result acknowledged",
    (
      await request(
        `/jobs/${polled.body.job.id}/result`,
        { status: "printed" },
        bearer
      )
    ).status === 200
  );
  check(
    "result payload removed from disk",
    !fs
      .readdirSync(temp)
      .some((f) =>
        fs
          .readFileSync(path.join(temp, f), "utf8")
          .includes('"data":"KOT test"')
      )
  );
  const state = await request("/status");
  check(
    "server status shows final result without token",
    state.body.recent[0].status === "printed" &&
      !JSON.stringify(state.body).includes(pair.body.device_token)
  );
  // --- 50+ printers, batching, capacity, phone follow-up, key renewal ---
  const sha = (v) => require("node:crypto").createHash("sha256").update(String(v)).digest("hex");
  const deviceFile = path.join(temp, `device-${sha(pair.body.device_id)}.json`);
  const queueFile = path.join(temp, `queue-${sha("pos_staging-erp.softwari.com_db:1")}.json`);
  const editJson = (file, change) => {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    change(data);
    fs.writeFileSync(file, JSON.stringify(data));
  };
  const station = (i) => `Station ${String(i).padStart(2, "0")}`;
  const inventory = [{ printerName: "Kitchen" }, ...Array.from({ length: 60 }, (_, i) => ({ printerName: station(i + 1) }))];
  const inv = await request("/inventory", { printers: inventory }, bearer);
  check("agent uploads more than 50 printers", inv.status === 200 && inv.body.ok === true && inv.body.printers === 61);
  const fan = await request("/jobs", {
    request_id: "test_request_fanout_1",
    device_id: pair.body.device_id,
    tickets: Array.from({ length: 45 }, (_, i) => ({ printer: station(i + 16), data: `T${i}`, type: "text", inv_no: `T${i}` }))
  });
  check("one order reaches 45 printers, up to Station 60", fan.status === 202 && fan.body.jobs.length === 45);
  check("phone is told the print PC is online", fan.body.online === true);
  const firstLease = await request("/jobs/next?wait=0&max=10", null, bearer);
  check(
    "new agents lease up to 10 tickets per poll",
    firstLease.body.jobs.length === 10 && firstLease.body.job.id === firstLease.body.jobs[0].id
  );
  const legacyLease = await request("/jobs/next?wait=0", null, bearer);
  check("older agents still get one ticket and no list", Boolean(legacyLease.body.job) && legacyLease.body.jobs === undefined);
  const leasedIds = new Set([...firstLease.body.jobs.map((j) => j.id), legacyLease.body.job.id]);
  for (;;) {
    const r = await request("/jobs/next?wait=0&max=10", null, bearer);
    if (!r.body.jobs.length) break;
    for (const j of r.body.jobs) leasedIds.add(j.id);
  }
  check("every ticket leased exactly once", leasedIds.size === 45 && fan.body.jobs.every((id) => leasedIds.has(id)));
  for (let i = 0; i < fan.body.jobs.length; i++) {
    await request(`/jobs/${fan.body.jobs[i]}/result`, i === 1 ? { status: "failed", reason: "printer_offline" } : { status: "printed" }, bearer);
  }
  const follow = await request("/jobs/results", { ids: fan.body.jobs.slice(0, 3) });
  const failedOne = follow.body.jobs?.find((j) => j.id === fan.body.jobs[1]);
  check(
    "phone sees the final state of its own tickets",
    follow.status === 200 && follow.body.jobs.length === 3 && failedOne.status === "failed" && failedOne.reason === "printer_offline"
  );
  const foreign = await request("/jobs/results", { ids: fan.body.jobs.slice(0, 3) }, "Session other");
  check("another business cannot read this till's tickets", foreign.status === 200 && foreign.body.jobs.length === 0);
  check("follow-up rejects malformed ticket ids", (await request("/jobs/results", { ids: ["../x"] })).status === 400);

  const batchOf = (n, tag) => ({
    request_id: `test_request_${tag}`,
    device_id: pair.body.device_id,
    tickets: Array.from({ length: n }, (_, i) => ({ printer: "Kitchen", data: `${tag}-${i}`, type: "text" }))
  });
  let accepted = true;
  for (let k = 0; k < 5; k++) accepted = accepted && (await request("/jobs", batchOf(100, `cap_${k}_x`))).status === 202;
  check("500 waiting tickets accepted (print PC off during a rush)", accepted);
  const over = await request("/jobs", batchOf(1, "cap_over_x"));
  check("ticket 501 refused with a clear message", over.status === 429 && /not taking tickets/.test(over.body.message));
  editJson(queueFile, (q) => {
    for (const j of q.jobs) if (!j.result) j.expires_at = Date.now() - 1;
  });
  check("finished tickets never block new ones", (await request("/jobs", batchOf(1, "cap_after_x"))).status === 202);
  editJson(queueFile, (q) => {
    const old = Array.from({ length: 700 }, (_, i) => ({
      id: sha(`old-${i}`),
      device_id: pair.body.device_id,
      created_at: Date.now() - 3600000,
      expires_at: Date.now() - 3600000,
      result: { status: "printed", reason: "" }
    }));
    q.jobs = [...old, ...q.jobs];
  });
  await request("/jobs", batchOf(1, "history_x"));
  const stored = JSON.parse(fs.readFileSync(queueFile, "utf8")).jobs;
  check(
    "history keeps the newest 1000 finished tickets and every waiting one",
    stored.filter((j) => j.result).length === 1000 &&
      stored.filter((j) => !j.result).length === 2 &&
      !stored.some((j) => j.id === sha("old-0"))
  );
  editJson(deviceFile, (d) => {
    d.last_seen = Date.now() - 60000;
  });
  const offline = await request("/jobs", batchOf(1, "offline_x"));
  check("phone is told when the print PC is offline", offline.status === 202 && offline.body.online === false && offline.body.expires_in === 120000);

  const jwtLib = deps("jsonwebtoken");
  const oldToken = jwtLib.sign(
    { purpose: "print-agent", device: pair.body.device_id, nonce: "aged-key", iat: Math.floor(Date.now() / 1000) - 46 * 86400 },
    "isolated-test-secret-not-a-real-signing-key",
    { expiresIn: "90d", issuer: "softwari-print", audience: serverOrigin }
  );
  editJson(deviceFile, (d) => {
    d.token_hash = sha(oldToken);
  });
  const oldBearer = "Bearer " + oldToken;
  const t0 = Date.now();
  const offer = await request("/jobs/next?wait=20&max=10", null, oldBearer);
  check(
    "a 46-day-old key is offered a fresh one, answered at once",
    offer.status === 200 && typeof offer.body.renew_token === "string" && Date.now() - t0 < 3000
  );
  check("the fresh key is not re-issued on every poll", (await request("/jobs/next?wait=0&max=10", null, oldBearer)).body.renew_token === undefined);
  const newBearer = "Bearer " + offer.body.renew_token;
  const afterSwitch = await request("/jobs/next?wait=0&max=10", null, newBearer);
  check("renewed key works and is not renewed again", afterSwitch.status === 200 && afterSwitch.body.renew_token === undefined);
  check("old key still accepted for requests already on the way", (await request("/jobs/next?wait=0&max=10", null, oldBearer)).status === 200);
  editJson(deviceFile, (d) => {
    d.previous_until = Date.now() - 1;
  });
  check("old key rejected after the grace window", (await request("/jobs/next?wait=0", null, oldBearer)).status === 401);
  check("renewed key keeps working", (await request("/jobs/next?wait=0", null, newBearer)).status === 200);
  check("unknown key for the same device rejected", (await request("/jobs/next?wait=0", null, bearer)).status === 401);

  check(
    "manager revokes pairing",
    (
      await request("/revoke", {}, "Session manager", { "X-Manage": "1" })
    ).status === 200
  );
  check(
    "revoked agent rejected",
    (await request("/jobs/next?wait=0", null, newBearer)).status === 401
  );
  check(
    "revocation restores legacy path",
    !moduleObject.exports.blocksLegacyRoom("1staging-erp.softwari.com")
  );
  check(
    "server address follows deployment; an old pinned download link is ignored (always latest)",
    state.body.server_url === serverOrigin &&
      state.body.download_url ===
        "https://github.com/MohamedMagdy90/print-agent/releases/latest/download/SoftwariPrintAgentSetup.zip"
  );
  const savedDownload = process.env.DIRECT_PRINT_DOWNLOAD_URL;
  delete process.env.DIRECT_PRINT_DOWNLOAD_URL;
  const defaults = { exports: {} };
  vm.runInThisContext(
    "(function(require,module,exports,__dirname){" + source + "\n})"
  )(requireModule, defaults, defaults.exports, apiRoot + "/src/modules/print-agent");
  app.use("/api/v1/print-agent-default", defaults.exports);
  const defaultStatus = await request("-default/status"); // -> /api/v1/print-agent-default/status
  check(
    "download button defaults to the latest stable release",
    defaultStatus.body.download_url ===
      "https://github.com/MohamedMagdy90/print-agent/releases/latest/download/SoftwariPrintAgentSetup.zip"
  );
  process.env.DIRECT_PRINT_DOWNLOAD_URL = savedDownload;
  const savedEnabled = process.env.DIRECT_PRINT_ENABLED;
  delete process.env.DIRECT_PRINT_ENABLED;
  const disabled = { exports: {} };
  vm.runInThisContext(
    "(function(require,module,exports,__dirname){" + source + "\n})"
  )(
    requireModule,
    disabled,
    disabled.exports,
    apiRoot + "/src/modules/print-agent"
  );
  check(
    "module defaults disabled when deployed without opt-in",
    !disabled.exports.blocksLegacyRoom("1staging-erp.softwari.com")
  );
  process.env.DIRECT_PRINT_ENABLED = savedEnabled;
  console.log(`${checks}/${checks} API checks passed`);
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
