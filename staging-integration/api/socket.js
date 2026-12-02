const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const { getuserIdFromQRCode } = require("./src/services/settings.service");
const { createOrderAnnouncer } = require("./src/services/orderAnnouncer");
let io = null;
// Order / kitchen changes announced by the server after they are saved (audit #7).
const orderAnnouncer = createOrderAnnouncer({ getIo: () => io });
/** room = posLicense + tenant (what the screens join); event = "new_order" | "order_update". */
function announceOrderChange(room, event, originSocketId = null) {
  return orderAnnouncer.announce(room, event, originSocketId);
}
/** A line / order was voided: every screen of the till gets "kitchen_void" (kitchen screens alert). */
function announceKitchenVoid(room, payload) {
  if (!io || !room || !payload) return false;
  io.to(room).emit("kitchen_void", payload);
  return true;
}
let jwtSecret = null;

// ---------------------------------------------------------------------------
// KOT / receipt print routing.
//
// Printing is a DEVICE responsibility, not a user type. A device that can print (the Main POS PC
// running the local Print Service) registers itself as a "print station" for its POS license room
// (posId + tenant). Every other device - handheld, tablet, mobile, any user - sends its print jobs
// here and they are delivered to exactly ONE station of that POS:
//   - explicit "Main POS PC" devices win over auto-detected ones (priority),
//   - then the station that has been online the longest (a short reconnect keeps its place),
//   - jobs are never sent back to the device that created them.
// Delivering to a single socket is what guarantees there is never a duplicate KOT.
//
// Devices running an older POS build do not register. While no new-style station is online, jobs
// are broadcast like before so an old build on the Main POS PC keeps printing during the roll-out.
//
// A station must also be ABLE to print this POS's jobs. Current builds report the printers their
// local Print Service has; they are compared with the printers configured for the POS license
// (receipt / additional kitchen printer / category printers). A device somewhere else (e.g. a head
// office browser left on "Main POS PC" signing in with a branch user) has none of the branch's
// printers and can no longer take the jobs away from the cashier PC that has them.
// ---------------------------------------------------------------------------
const PRINT_JOB_EVENTS = [
  "new_order_child_user",
  "new_kitchen_order_child_user",
  "new_invoice_print_child_user",
  "new_invoice_return_print_child_user",
  "new_table_update_child_user",
  "new_order_item_cancell_user",
  "new_order_cancell_user",
];
// A station that drops off briefly (network blip, page reload) keeps its place in the queue.
const STATION_GRACE_MS = 60 * 1000;
// room -> Map(deviceId -> { deviceId, since, priority, tier, matched, userId, username, deviceName, sockets: Map(socketId -> ts) })
const stationRooms = new Map();
// Can the station print this POS's jobs?
//   2 - its Print Service has at least one printer configured for this POS (more matches rank higher)
//   1 - unknown: older POS build (no printer list) or no printer configured for the POS
//   0 - no Print Service, or none of the POS's printers is installed on it
const TIER_MATCH = 2;
const TIER_UNKNOWN = 1;
const TIER_NONE = 0;
const PRINTER_CONFIG_TTL_MS = 60 * 1000;
// room -> { at, names: [{ name, tail }] | null }
const printerConfigCache = new Map();

function tenantFromDb(db) {
  const m = /^pos_(.+)_db$/.exec(String(db || ""));
  return m ? m[1] : null;
}
function cleanDeviceId(value) {
  const s = String(value || "");
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null;
}
function cleanText(value, max) {
  const s = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return s ? s.slice(0, max) : null;
}
function isConnected(socketId) {
  const s = io && io.sockets.sockets.get(socketId);
  return Boolean(s && s.connected);
}
// Printer names are compared case-insensitively; "\\PC\GKOT" (shared printer) also counts as "gkot".
function printerKeys(value) {
  const s = String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").trim().toLowerCase();
  if (!s) return null;
  const name = s.slice(0, 255);
  const tail = name.split(/[\\/]/).filter(Boolean).pop() || name;
  return { name, tail };
}
// Printer names reported by the device (Print Service /getPrinters shape or plain strings).
function cleanPrinterList(list) {
  if (!Array.isArray(list)) return null;
  const keys = new Set();
  for (const item of list.slice(0, 200)) {
    const raw = item && typeof item === "object" ? item.printerName || item.name : item;
    const k = printerKeys(raw);
    if (k) {
      keys.add(k.name);
      keys.add(k.tail);
    }
  }
  return keys;
}
// Printers configured for one POS license (cached briefly; null = cannot tell).
async function configuredPrinters(userDb, posLicense, room) {
  const hit = printerConfigCache.get(room);
  if (hit && Date.now() - hit.at < PRINTER_CONFIG_TTL_MS) return hit.names;
  const { getMySqlPromiseConnection } = require("./src/config/mysql.db");
  let conn = null;
  let names = null;
  try {
    conn = await getMySqlPromiseConnection(userDb);
    const [settings] = await conn.query(
      "SELECT default_printer, kitchen_additional_printer FROM print_settings WHERE pos_license = ?",
      [posLicense]
    );
    const [categories] = await conn.query(
      "SELECT DISTINCT printer FROM category_printers WHERE pos_license = ?",
      [posLicense]
    );
    const seen = new Map();
    const add = (v) => {
      const k = printerKeys(v);
      if (k && !seen.has(k.name)) seen.set(k.name, k);
    };
    (settings || []).forEach((r) => {
      add(r.default_printer);
      add(r.kitchen_additional_printer);
    });
    (categories || []).forEach((r) => add(r.printer));
    names = [...seen.values()];
  } catch (error) {
    // e.g. a tenant schema without these tables: no printer-based ranking for this POS
    console.error("[print-station] printer config lookup failed:", error && (error.code || error.message));
    names = null;
  } finally {
    if (conn) conn.release();
  }
  printerConfigCache.set(room, { at: Date.now(), names });
  return names;
}
function stationTier(claim, configured) {
  const reported =
    claim &&
    (Object.prototype.hasOwnProperty.call(claim, "printers") ||
      Object.prototype.hasOwnProperty.call(claim, "print_service"));
  if (!reported) return { tier: TIER_UNKNOWN, matched: 0 }; // older POS build
  if (claim.print_service === false) return { tier: TIER_NONE, matched: 0 };
  const local = cleanPrinterList(claim.printers);
  if (!local || !configured || !configured.length) return { tier: TIER_UNKNOWN, matched: 0 };
  let matched = 0;
  for (const k of configured) if (local.has(k.name) || local.has(k.tail)) matched++;
  return matched > 0 ? { tier: TIER_MATCH, matched } : { tier: TIER_NONE, matched: 0 };
}
// Is station a a better receiver than station b?
function betterStation(a, b) {
  if (!b) return true;
  const at = a.tier == null ? TIER_UNKNOWN : a.tier;
  const bt = b.tier == null ? TIER_UNKNOWN : b.tier;
  if (at !== bt) return at > bt;
  if ((a.matched || 0) !== (b.matched || 0)) return (a.matched || 0) > (b.matched || 0);
  if (a.priority !== b.priority) return a.priority > b.priority;
  return a.since < b.since;
}
// Only a signed-in POS session may act as the print station of its own POS license.
async function verifyStationClaim(claim) {
  const token = String((claim && claim.token) || "");
  if (!token || !jwtSecret) return null;
  let decoded;
  try {
    // Expiry is not a concern here: the token must still be the live session token (checked below).
    decoded = jwt.verify(token, jwtSecret, { ignoreExpiration: true });
  } catch (e) {
    return null;
  }
  const tenant = tenantFromDb(decoded && decoded.userDb);
  if (!tenant || decoded.posLicense == null || !decoded.userId) return null;
  const room = `${decoded.posLicense}${tenant}`;
  if (room !== String(claim.room || "")) return null;
  const { getMySqlPromiseConnection } = require("./src/config/mysql.db");
  let conn = null;
  try {
    conn = await getMySqlPromiseConnection(decoded.userDb);
    const [rows] = await conn.query(
      `SELECT u.username FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.user_id = ? AND s.jwt_token = ? LIMIT 1`,
      [decoded.userId, token]
    );
    if (!rows.length) return null;
    return { room, userId: decoded.userId, username: rows[0].username, userDb: decoded.userDb, posLicense: decoded.posLicense };
  } finally {
    if (conn) conn.release();
  }
}

function registerStation(socket, info) {
  if (!stationRooms.has(info.room)) stationRooms.set(info.room, new Map());
  const stations = stationRooms.get(info.room);
  let entry = stations.get(info.deviceId);
  if (!entry) {
    entry = { deviceId: info.deviceId, since: Date.now(), sockets: new Map() };
    stations.set(info.deviceId, entry);
  }
  if (entry.cleanupTimer) {
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = null;
  }
  // newest tab of the device last
  entry.sockets.delete(socket.id);
  entry.sockets.set(socket.id, Date.now());
  entry.priority = info.priority;
  entry.tier = info.tier == null ? TIER_UNKNOWN : info.tier;
  entry.matched = info.matched || 0;
  entry.userId = info.userId;
  entry.username = info.username;
  entry.deviceName = info.deviceName;
  socket.data.station = { room: info.room, deviceId: info.deviceId };
}

function unregisterStation(socket) {
  const st = socket.data && socket.data.station;
  if (!st) return null;
  socket.data.station = null;
  const stations = stationRooms.get(st.room);
  const entry = stations && stations.get(st.deviceId);
  if (entry) {
    entry.sockets.delete(socket.id);
    if (entry.sockets.size === 0 && !entry.cleanupTimer) {
      entry.cleanupTimer = setTimeout(() => {
        const s = stationRooms.get(st.room);
        const e = s && s.get(st.deviceId);
        if (e && e.sockets.size === 0) {
          s.delete(st.deviceId);
          if (!s.size) stationRooms.delete(st.room);
        }
      }, STATION_GRACE_MS);
      if (entry.cleanupTimer.unref) entry.cleanupTimer.unref();
    }
  }
  return st.room;
}

// The station that receives this POS's print jobs right now (null when none is online).
function activeStation(room, excludeSocketId) {
  const stations = stationRooms.get(String(room || ""));
  if (!stations) return null;
  let best = null;
  for (const entry of stations.values()) {
    const ids = [...entry.sockets.keys()].filter((id) => id !== excludeSocketId && isConnected(id));
    if (!ids.length) continue;
    if (betterStation(entry, best && best.entry)) {
      best = { entry, socketId: ids[ids.length - 1] };
    }
  }
  return best;
}

function stationStatus(room) {
  const best = activeStation(room, null);
  const stations = stationRooms.get(String(room || ""));
  const online = stations
    ? [...stations.values()].filter((e) => [...e.sockets.keys()].some(isConnected)).length
    : 0;
  if (!best) return { active: false, stations: 0 };
  return {
    active: true,
    device_id: best.entry.deviceId,
    device_name: best.entry.deviceName || null,
    user: best.entry.username || null,
    explicit: best.entry.priority > 1,
    // true: has this POS's printers, false: has none of them, null: unknown (older build / none configured)
    printers_ok: best.entry.tier === TIER_MATCH ? true : best.entry.tier === TIER_NONE ? false : null,
    stations: online,
  };
}

function broadcastStationStatus(room) {
  if (!io || !room) return;
  io.to(room).emit("print_station_status", stationStatus(room));
}

// Devices on an older POS build (they never introduce themselves) - they may still print broadcasts.
function hasLegacyPeers(room, senderId) {
  const ids = io.sockets.adapter.rooms.get(room);
  if (!ids) return false;
  for (const id of ids) {
    if (id === senderId) continue;
    const s = io.sockets.sockets.get(id);
    if (s && !(s.data && s.data.printV2)) return true;
  }
  return false;
}

function routePrintJob(socket, event, payload, room, ack) {
  const reply = typeof ack === "function" ? ack : () => {};
  const target = String(room == null ? "" : room);
  if (!target) return reply({ ok: false, reason: "no_room" });
  try {
    if (require("./src/modules/print-agent/routes").blocksLegacyRoom(target)) {
      return reply({
        ok: false,
        reason: "direct_required",
        message: "This staging till uses direct printing. Reload this device before sending another ticket.",
      });
    }
  } catch (error) {
    console.error("[staging-direct-print] route guard unavailable:", error.code || error.name);
    return reply({ ok: false, reason: "direct_unavailable" });
  }
  const station = activeStation(target, socket.id);
  if (station) {
    const body = payload && typeof payload === "object" ? payload : { data: payload };
    io.to(station.socketId).emit(event, { ...body, _routed: true });
    return reply({
      ok: true,
      routed: true,
      station: station.entry.username || null,
      device: station.entry.deviceName || null,
    });
  }
  if (hasLegacyPeers(target, socket.id)) {
    socket.to(target).emit(event, payload);
    return reply({ ok: true, routed: false, legacy: true });
  }
  return reply({ ok: false, reason: "no_station" });
}

function initializeSocket(server, config) {
  jwtSecret = config && config.JWT_SECRET;
  io = new Server(server, {
    path: config.ENVIRONMENT === "local" ? "" : "/api/socket.io",
    cors: {
      credentials: true,
      origin: [config.FRONTEND_DOMAIN, "http://localhost:5173"],
      methods: ["GET", "POST"],
      allowedHeaders: ["Content-Type"],
    },
  });
  io.on("connection", (socket) => {
    socket.on("disconnect", () => {
      // // console.log("Client disconnected:", socket.id);
      const room = unregisterStation(socket);
      if (room) broadcastStationStatus(room);
    });
    socket.on("authenticate", async (userId) => {
      socket.join(userId);
    });
    // ---- print station (device role) ----
    // Every current POS build introduces itself; answers with the POS's station status.
    socket.on("print_station_hello", (room, ack) => {
      socket.data.printV2 = true;
      const target = String(room == null ? "" : room);
      if (target) socket.join(target);
      if (typeof ack === "function") ack(stationStatus(target));
    });
    socket.on("register_print_station", async (claim, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      socket.data.printV2 = true;
      try {
        const deviceId = cleanDeviceId(claim && claim.device_id);
        if (!deviceId) return reply({ ok: false, reason: "invalid_device" });
        const who = await verifyStationClaim(claim);
        if (!who) return reply({ ok: false, reason: "unauthorized" });
        const configured = await configuredPrinters(who.userDb, who.posLicense, who.room);
        const { tier, matched } = stationTier(claim, configured);
        // the device went away while we were checking its session
        if (!socket.connected) return reply({ ok: false, reason: "disconnected" });
        const previous = socket.data.station;
        if (previous && previous.room !== who.room) {
          unregisterStation(socket);
          broadcastStationStatus(previous.room);
        }
        registerStation(socket, {
          room: who.room,
          deviceId,
          priority: claim.explicit ? 2 : 1,
          tier,
          matched,
          userId: who.userId,
          username: who.username,
          deviceName: cleanText(claim.device_name, 60),
        });
        socket.join(who.room);
        broadcastStationStatus(who.room);
        const status = stationStatus(who.room);
        return reply({
          ok: true,
          ...status,
          is_active: status.device_id === deviceId,
          this_device_printers_ok: tier === TIER_MATCH ? true : tier === TIER_NONE ? false : null,
        });
      } catch (error) {
        console.error("[print-station] register failed:", error && (error.code || error.message));
        return reply({ ok: false, reason: "error" });
      }
    });
    socket.on("unregister_print_station", (ack) => {
      const room = unregisterStation(socket);
      if (room) broadcastStationStatus(room);
      if (typeof ack === "function") ack({ ok: true });
    });
    socket.on("new_order_backend", (payload, userId) => {
      // audit #7: the server already announced this device's new order, don't ring twice
      if (orderAnnouncer.relayCovered(userId, "new_order", socket.id)) return;
      socket.to(userId).emit("new_order", payload);
    });
    socket.on("new_qrorder_backend", async (payload, qrcode) => {
      try {
        const user = await getuserIdFromQRCode(qrcode);
        const socket_auth = user.pos_license + user.tenant;
        // // console.log(socket_auth)
        socket.to(socket_auth).emit("new_qrorder", payload);
      } catch (error) {
        // // console.log(error);
      }
    });
    socket.on("order_update_backend", (payload, userId) => {
      if (orderAnnouncer.relayCovered(userId, "order_update", socket.id)) return;
      socket.to(userId).emit("order_update", payload);
    });
    // Print jobs (KOT, receipts, cancellations) from devices that do not print themselves.
    PRINT_JOB_EVENTS.forEach((event) => {
      socket.on(event, (payload, room, ack) => routePrintJob(socket, event, payload, room, ack));
    });
    socket.on("customer_display_update", (payload, userId) => {
      socket.to(userId).emit("customer_display_update", payload);
    });
  });
  return io;
}
function emitStockItemStatusUpdate({ auth, itemId, inStock, stockQuantity, type }) {
  // console.log(`[SocketIO] emitStockItemStatusUpdate triggered. Room/Auth: "${auth}", Item ID: ${itemId}, Type: "${type || 'status'}"`);
  const io = getIO();
  if (type === 'stock_quantity_update') {
    const clients = io.sockets.adapter.rooms.get(auth);
    // console.log(`[SocketIO] Emitting "stock_quantity_updated" to Room: "${auth}". Active cashier clients in room: ${clients ? clients.size : 0}`);
    io.to(auth).emit("stock_quantity_updated", {
      itemId: itemId,
      stockQuantity,
    });
  } else {
    const clients = io.sockets.adapter.rooms.get(auth);
    // console.log(`[SocketIO] Emitting "item_stock_status_updated" to Room: "${auth}". Active cashier clients in room: ${clients ? clients.size : 0}`);
    io.to(auth).emit("item_stock_status_updated", {
      itemId: itemId,
      inStock,
    });
  }
}
// Retail: items added / edited in the ERP (Manage Product & Services) were written to this till.
function emitMenuItemsUpdated({ auth, itemIds, categories }) {
  const io = getIO();
  io.to(auth).emit("menu_items_updated", {
    itemIds: itemIds || [],
    categories: categories || [],
  });
}
function emitStoreStatusUpdate({ auth, status }) {
  // // console.log(auth, 'socket auth');
  const io = getIO();
  io.to(auth).emit("store_status_update", {
    status,
  });
}
function emitCompleteItemSyncRafeeq({ auth, status }) {
  const io = getIO();
  io.to(auth).emit("item_sync_status_update", {
    status,
  });
}
// Rafeeq orders reach every device of the POS (notification); only the active print station prints.
function emitNewRafeeqItemOrder({ auth, data }) {
  const io = getIO();
  const station = activeStation(auth, null);
  io.to(auth).emit("new_rafeeq_items_order", {
    data,
    print_socket_id: station ? station.socketId : null,
  });
}
function emitNewRafeeqItemOrderStatusUpdate({ auth, data }) {
  // // console.log('item cancel sock');
  const io = getIO();
  const station = activeStation(auth, null);
  io.to(auth).emit("new_rafeeq_items_order_status_update", {
    data,
    print_socket_id: station ? station.socketId : null,
  });
}
function userlogOutonNewSession({ auth, data }) {
  // // console.log('sending user ogout sokck')
  const io = getIO();
  io.to(auth).emit("user_session_end", {
    data,
  });
}
// Is this device currently online as a print station (any POS)? Used by the login session rules.
function isActiveStationDevice(deviceId) {
  const id = cleanDeviceId(deviceId);
  if (!id || !io) return false;
  for (const stations of stationRooms.values()) {
    const entry = stations.get(id);
    if (entry && [...entry.sockets.keys()].some(isConnected)) return true;
  }
  return false;
}
function getIO() {
  if (!io) {
    throw new Error("Socket.IO not initialized!");
  }
  return io;
}
module.exports = {
  initializeSocket,
  getIO,
  emitStockItemStatusUpdate,
  emitMenuItemsUpdated,
  emitCompleteItemSyncRafeeq,
  emitStoreStatusUpdate,
  emitNewRafeeqItemOrder,
  emitNewRafeeqItemOrderStatusUpdate,
  userlogOutonNewSession,
  isActiveStationDevice,
  announceOrderChange,
  announceKitchenVoid,
  PRINT_JOB_EVENTS,
};
