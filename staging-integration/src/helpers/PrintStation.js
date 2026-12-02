// Printing is a DEVICE role, not a user type.
//
// Any POS user can sign in on any device. A device that has the local Print Service (the Main POS PC)
// prints its own receipts/KOTs and is registered on the server as the "print station" of its POS;
// every other device (handheld, tablet, a second terminal without a printer) sends its print jobs to
// the server, which delivers each job to exactly ONE station of that POS (no duplicate KOTs).
//
// Role of this device (Print Settings > "This device"):
//   auto - prints when the Print Service has been seen on this device (default)
//   on   - always the print station ("Main POS PC"); wins over auto-detected stations.
//          Only for the POS (license) it was chosen on: the same browser signed in with a user of
//          another POS / branch behaves as "auto" there and never takes that branch's jobs.
//   off  - never prints; always sends jobs to the station
import toast from "react-hot-toast";
import { PRINTER_SERVER } from "../config/config";
import { initSocket } from "../utils/socket";
import { t } from "../i18n";
import { getUserDetailsInLocalStorage } from "./UserDetails";
import { withJoinedTables } from "./TableGroups";

const DEVICE_ID_KEY = "pos_device_id";
const MODE_KEY = "pos_print_station_mode";
const MODE_ROOM_KEY = "pos_print_station_room"; // POS the "Main POS PC" choice belongs to
const SEEN_KEY = "pos_print_service_seen";
export const PRINT_STATION_EVENT = "pos:print-station-changed"; // role of this device changed
export const PRINT_STATION_STATUS_EVENT = "pos:print-station-status"; // station of the POS changed
export const PRINT_STATION_MODES = ["auto", "on", "off"];

function ls() {
  try {
    return window.localStorage;
  } catch (e) {
    return null;
  }
}
function read(key) {
  try {
    const s = ls();
    return s ? s.getItem(key) : null;
  } catch (e) {
    return null;
  }
}
function write(key, value) {
  try {
    const s = ls();
    if (s) s.setItem(key, value);
  } catch (e) {
    // storage full / blocked: the role falls back to auto-detection
  }
}
function notify(eventName = PRINT_STATION_EVENT) {
  try {
    window.dispatchEvent(new CustomEvent(eventName));
  } catch (e) {
    // ignore
  }
}

// Stable id of this browser/device (kept across sign-outs and user changes).
export function getDeviceId() {
  let id = read(DEVICE_ID_KEY);
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id =
      "d" +
      Date.now().toString(36) +
      Math.random().toString(36).slice(2, 10) +
      Math.random().toString(36).slice(2, 10);
    write(DEVICE_ID_KEY, id);
  }
  return id;
}

// POS print room of the signed-in user: "<posId><tenant>" (same key the server uses).
export function getPrintRoom() {
  try {
    const u = getUserDetailsInLocalStorage()?.user;
    if (!u || u.posId == null || u.posId === "" || !u.tenant) return null;
    return String(u.posId) + u.tenant;
  } catch (e) {
    return null;
  }
}
function storedMode() {
  const m = read(MODE_KEY);
  return PRINT_STATION_MODES.includes(m) ? m : "auto";
}
export function getPrintStationMode() {
  const mode = storedMode();
  if (mode !== "on") return mode;
  const bound = read(MODE_ROOM_KEY);
  // chosen before the choice was tied to a POS: bound on the first signed-in screen (bindMainPcChoice)
  if (!bound) return "on";
  const room = getPrintRoom();
  // pos-room-fix: a choice made while sign-ins lacked the till was bound to "undefined<tenant>";
  // it belongs to the till this device is signed in to now (same business).
  if (room && room !== bound && /^(undefined|null)/.test(bound)) {
    const tenant = String(getUserDetailsInLocalStorage()?.user?.tenant || "");
    if (tenant && bound.replace(/^(undefined|null)/, "") === tenant) {
      write(MODE_ROOM_KEY, room);
      return "on";
    }
  }
  return !room || room === bound ? "on" : "auto";
}
export function setPrintStationMode(mode) {
  const m = PRINT_STATION_MODES.includes(mode) ? mode : "auto";
  write(MODE_KEY, m);
  if (m === "on") write(MODE_ROOM_KEY, getPrintRoom() || "");
  notify();
}
// A "Main POS PC" choice made by an older build belongs to the POS this device is signed in to now.
export function bindMainPcChoice(room) {
  if (!room || storedMode() !== "on" || read(MODE_ROOM_KEY)) return;
  write(MODE_ROOM_KEY, room);
}
export function hasSeenPrintService() {
  return read(SEEN_KEY) === "1";
}

// Does THIS device print (its own receipts + the jobs routed to it)?
export function isPrintStationDevice() {
  const mode = getPrintStationMode();
  if (mode === "on") return true;
  if (mode === "off") return false;
  return hasSeenPrintService();
}
export function isExplicitPrintStation() {
  return getPrintStationMode() === "on";
}

// Quiet check for the local Print Service (no toasts, no circuit breaker - handhelds have no service).
// A device that has seen the service once stays a print station in "auto" (a slow service start must
// not silently turn the Main POS PC into a terminal); use "off" to stop printing on a device.
let detecting = null;
export function detectPrintService(timeoutMs = 2500) {
  if (detecting) return detecting;
  detecting = (async () => {
    const raw = PRINTER_SERVER || "http://localhost:2182/";
    const base = raw.endsWith("/") ? raw : `${raw}/`;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => controller && controller.abort(), timeoutMs);
    let ok = false;
    try {
      const res = await fetch(`${base}me`, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        signal: controller ? controller.signal : undefined,
      });
      try {
        await res.text();
      } catch (e) {
        // ignore
      }
      ok = res.status === 200;
    } catch (e) {
      ok = false;
    } finally {
      clearTimeout(timer);
      detecting = null;
    }
    if (ok && !hasSeenPrintService()) {
      write(SEEN_KEY, "1");
      notify();
    }
    return ok;
  })();
  return detecting;
}

// Printers of the local Print Service, reported when this device registers as a print station so
// the server can tell the PC that really has this POS's printers from a device that has none.
// Quiet (no toasts, no circuit breaker). { service: false } = no Print Service answered;
// printers: null = it answered but the list could not be read.
export async function detectLocalPrinters(timeoutMs = 4000) {
  const raw = PRINTER_SERVER || "http://localhost:2182/";
  const base = raw.endsWith("/") ? raw : `${raw}/`;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (controller) controller.abort();
  }, timeoutMs);
  try {
    const res = await fetch(`${base}getPrinters`, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: controller ? controller.signal : undefined,
    });
    let body = null;
    try {
      body = await res.json();
    } catch (e) {
      body = null;
    }
    const list = body && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : null;
    if (res.status !== 200 || !list) return { service: true, printers: null };
    const printers = [];
    for (const item of list.slice(0, 200)) {
      const name = item && typeof item === "object" ? item.printerName || item.name : item;
      if (typeof name === "string" && name.trim()) printers.push(name.trim().slice(0, 255));
    }
    return { service: true, printers };
  } catch (e) {
    // slow answer (busy printing) = something is listening: unknown, not "no Print Service"
    return timedOut ? { service: true, printers: null } : { service: false, printers: null };
  } finally {
    clearTimeout(timer);
  }
}
// Compact fingerprint of a detectLocalPrinters() result (re-register only when it changes).
export function printersSignature(local) {
  if (!local) return "";
  if (!local.service) return "none";
  if (!Array.isArray(local.printers)) return "unknown";
  return [...local.printers].map((p) => p.toLowerCase()).sort().join("|");
}

// Short label shown to the other devices ("Printing on: Windows - Chrome").
export function getDeviceLabel() {
  try {
    const ua = navigator.userAgent || "";
    const os = /Windows/i.test(ua)
      ? "Windows"
      : /Android/i.test(ua)
        ? "Android"
        : /iPhone|iPad|iPod/i.test(ua)
          ? "iOS"
          : /Mac OS X/i.test(ua)
            ? "Mac"
            : /Linux/i.test(ua)
              ? "Linux"
              : "Device";
    const br = /Edg\//.test(ua)
      ? "Edge"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : /Safari\//.test(ua)
            ? "Safari"
            : "";
    return br ? `${os} - ${br}` : os;
  } catch (e) {
    return "Device";
  }
}

// pos-room-fix: why the server last refused THIS device as print station ("unauthorized", ...);
// null = accepted or not asked. Shown in Print Settings instead of failing silently.
let lastRefusal = null;
export function getStationRefusal() {
  return lastRefusal;
}
export function setStationRefusal(reason) {
  const next = reason ? String(reason) : null;
  if (next === lastRefusal) return;
  lastRefusal = next;
  notify(PRINT_STATION_STATUS_EVENT);
}
// Last station status pushed by the server for this POS (shown in Print Settings).
let lastStatus = null;
export function getPrintStationStatus() {
  return lastStatus;
}
export function setPrintStationStatus(status) {
  lastStatus = status && typeof status === "object" ? status : null;
  notify(PRINT_STATION_STATUS_EVENT);
}

// Send a print job (KOT / receipt / cancellation) to this POS's print station.
export async function routePrintJob(socket, isSocketConnected, eventName, data, room) {
  if (typeof window !== "undefined" && window.location.hostname === "staging-pos.softwari.com") {
    try {
      const { tryDirectPrint } = await import("./DirectPrinting");
      if (await tryDirectPrint(eventName, data, room)) return;
    } catch (error) {
      toast.error(
        error?.message || "Direct printing failed. Check Print Settings before reprinting.",
        { id: "direct-print-failed", duration: 12000 }
      );
      return; // no socket fallback: a lost HTTP answer may already have printed
    }
  }
  if (!socket) return;
  if (!isSocketConnected) initSocket();
  // the job carries its table group, so the station prints "Table 8 + 9" even if its own list is older
  socket.emit(eventName, { data: withJoinedTables(data) }, room, (ack) => {
    if (ack && ack.ok === false && ack.reason === "no_station") {
      toast.error(
        t("No print station is online for this POS. The order is saved but was not printed - open the POS on the Main POS PC."),
        { id: "no-print-station", duration: 8000 }
      );
    }
    if (ack && ack.ok === false && ["direct_required", "direct_unavailable"].includes(ack.reason)) {
      toast.error(ack.message || "Direct printing is unavailable. Check Print Settings before reprinting.", {
        id: "direct-print-route",
        duration: 10000,
      });
    }
  });
}

// Detect the Print Service as early as possible (also on the sign-in page, so the first sign-in of a
// Main POS PC already marks its session as a print-station session).
if (typeof window !== "undefined" && getPrintStationMode() === "auto" && !hasSeenPrintService()) {
  setTimeout(() => detectPrintService(), 0);
}
