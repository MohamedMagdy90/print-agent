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
  check(
    "manager revokes pairing",
    (
      await request("/revoke", {}, "Session manager", { "X-Manage": "1" })
    ).status === 200
  );
  check(
    "revoked agent rejected",
    (await request("/jobs/next?wait=0", null, bearer)).status === 401
  );
  check(
    "revocation restores legacy path",
    !moduleObject.exports.blocksLegacyRoom("1staging-erp.softwari.com")
  );
  check(
    "installation metadata follows deployment configuration",
    state.body.server_url === serverOrigin &&
      state.body.download_url === process.env.DIRECT_PRINT_DOWNLOAD_URL
  );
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
