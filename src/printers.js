'use strict';
/**
 * Printer registry and automatic profiles - any brand, USB or network, no setup:
 *   - Windows printers come from the spooler (USB, network, shared "\\PC\Printer").
 *   - A printer on a TCP/IP port gets its IP read from the port name, so ESC/POS jobs go straight
 *     to it over the LAN (fast, and an unplugged printer is detected in ~2 s).
 *   - Mode per printer: escpos for known ESC/POS receipt printers and "Generic / Text Only"
 *     drivers; driver (Windows driver) for everything else. Overridable on the status page.
 */
const config = require('./config');

const RAW_HINT =
  /generic\s*\/\s*text\s*only|text\s*only|esc\s*\/?\s*pos|\bpos[-\s_]?(58|76|80)\b|\bpos(58|80)|\b(58|80)\s*mm|thermal|receipt|xprinter|\bxp[-\s]?\w*\d|rongta|\brp[-\s]?\d{2,3}|\btm[-\s]?(t|m|p|l|h)\d|bixolon|\bsrp[-\s]?\d|hprt|gprinter|\bgp[-\s]?\d|sewoo|\blk[-\s]?t\d|citizen\s*ct[-\s]?s|\bct[-\s]?s\d|sunmi|munbyn|zjiang|\bzj[-\s]?\d|hoin|netum|issyzone|winpos|posiflex|\b(58|80)\s*series|black\s*copper|aclas|sam4s/i;

const DRIVER_ONLY =
  /\btm[-\s]?u\d|\bstar\b|\btsp\s?1\d\d|\btsp\s?(6|7|8)\d\d|mc[-\s]?print|futureprnt|\bsp\s?7\d\d|microsoft|pdf|\bxps\b|onenote|\bfax\b|send to|laserjet|deskjet|officejet|\benvy\b|pixma|imageclass|imagerunner|brother|ricoh|kyocera|xerox|lexmark|konica|\bsharp\b|canon|\bhp\b|dymo|zebra|zdesigner|\btsc\b|godex|label/i;

const NOT_IP_PORT = /^(usb|lpt|com|wsd|file|portprompt|nul|xps|ne\d|shrfax|tsport|ts\d)/i;
const DOTS = { 80: 576, 58: 384 };

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function lastSegment(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('\\');
  return i >= 0 ? s.slice(i + 1) : s;
}

function ipFromPort(port) {
  const p = String(port || '');
  if (!p || NOT_IP_PORT.test(p)) return null;
  const m = p.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/);
  if (!m || m.slice(1).some((n) => Number(n) > 255)) return null;
  return m.slice(1).join('.');
}

function autoMode(desc) {
  if (desc.source === 'network') return { mode: 'escpos', why: 'network printer without a Windows driver' };
  if (DRIVER_ONLY.test(desc.driver) || DRIVER_ONLY.test(desc.name)) return { mode: 'driver', why: 'printer needs its Windows driver' };
  if (RAW_HINT.test(`${desc.name} ${desc.driver}`)) return { mode: 'escpos', why: 'ESC/POS receipt printer' };
  return { mode: 'driver', why: 'unknown model: Windows driver (works with any printer)' };
}

function autoPaper(desc) {
  return /(^|[^0-9])(58|57|48)\s*(mm)?([^0-9]|$)|pos[-\s_]?58|58\s*series/i.test(`${desc.name} ${desc.driver}`) ? 58 : 80;
}

/** CSS pixels for a printable width in dots at 203 dpi (8 dots/mm). */
function cssWidthForDots(dots) {
  return Math.round(((dots / 8) * 96) / 25.4);
}

class PrinterRegistry {
  constructor(opts) {
    this.log = opts.log;
    this.spool = opts.spool || null;
    this.windows = [];
    this.listedAt = 0;
    this.listError = null;
    this.refreshing = null;
    this.status = new Map();
  }

  start() {
    this.refresh().catch(() => {});
    setInterval(() => this.refresh().catch(() => {}), 20000).unref();
  }

  refresh() {
    if (!this.spool) {
      this.listedAt = Date.now();
      return Promise.resolve(this.all());
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const list = await this.spool.list();
        if (Array.isArray(list)) {
          const before = this.windows.map((p) => p.name).sort().join('|');
          this.windows = list.map((p) => Object.assign({ source: 'windows' }, p));
          const after = this.windows.map((p) => p.name).sort().join('|');
          if (before !== after) this.log.info(`printers: ${after.split('|').filter(Boolean).join(', ') || '(none)'}`);
        }
        this.listedAt = Date.now();
        this.listError = null;
      } catch (error) {
        this.listError = error.message;
        this.log.error('printer discovery failed:', error.message);
      } finally {
        this.refreshing = null;
      }
      return this.all();
    })();
    return this.refreshing;
  }

  networkPrinters() {
    return (config.get().networkPrinters || [])
      .filter((p) => p && p.name && p.ip)
      .map((p) => ({
        source: 'network',
        name: String(p.name),
        port: `${p.ip}:${p.port || 9100}`,
        driver: 'ESC/POS (network)',
        ip: String(p.ip),
        tcpPort: Number(p.port) || 9100,
        paperMm: Number(p.paperMm) || 0,
        statusText: '',
        down: false,
        jobs: 0,
      }));
  }

  all() {
    return this.windows.concat(this.networkPrinters());
  }

  /** Match the name the POS sends: exact, case-insensitive, then "\\PC\GKOT" <-> "GKOT". */
  find(name) {
    if (!name) return null;
    const list = this.all();
    const n = norm(name);
    const tail = norm(lastSegment(name));
    return (
      list.find((p) => p.name === name) ||
      list.find((p) => norm(p.name) === n) ||
      list.find((p) => norm(lastSegment(p.name)) === tail) ||
      list.find((p) => p.share && norm(p.share) === tail) ||
      null
    );
  }

  async findOrRefresh(name) {
    let desc = this.find(name);
    if (!desc && this.spool && Date.now() - this.listedAt > 3000) {
      await this.refresh();
      desc = this.find(name);
    }
    return desc;
  }

  /** Effective settings for one printer. hints.dot: the POS asked for dot-matrix handling. */
  profile(desc, hints) {
    const s = config.printerSettings(desc.name);
    const explicit = s.mode === 'escpos' || s.mode === 'driver';
    const auto = autoMode(desc);
    let mode = explicit ? s.mode : auto.mode;
    let why = explicit ? 'set on status page' : auto.why;
    if (!explicit && hints && hints.dot && desc.source === 'windows') {
      mode = 'driver';
      why = 'dot-matrix job';
    }
    if (desc.source === 'network') mode = 'escpos';
    const paperMm = Number(s.paperMm) || Number(desc.paperMm) || autoPaper(desc);
    const dots = Number(s.dots) || DOTS[paperMm] || 576;
    return {
      name: desc.name,
      source: desc.source,
      mode,
      why,
      paperMm,
      dots,
      cssWidth: cssWidthForDots(dots),
      darkness: s.darkness || 'normal',
      cut: s.cut !== false,
      feedLines: Number.isFinite(Number(s.feedLines)) ? Number(s.feedLines) : 4,
      drawerPin: s.drawerPin || '2',
      ip: desc.ip || ipFromPort(desc.port) || null,
      tcpPort: Number(desc.tcpPort) || Number(s.tcpPort) || 9100,
      setting: s.mode,
    };
  }

  /** Windows' view of the printer (cached 2 s). null = unknown. */
  async windowsStatus(name) {
    if (!this.spool) return null;
    const hit = this.status.get(name);
    if (hit && Date.now() - hit.at < 2000) return hit.desc;
    try {
      const desc = await this.spool.status(name);
      this.status.set(name, { at: Date.now(), desc });
      return desc;
    } catch (error) {
      return null;
    }
  }
}

module.exports = { PrinterRegistry, autoMode, autoPaper, ipFromPort, cssWidthForDots, lastSegment };
