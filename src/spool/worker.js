'use strict';
/**
 * Spool worker (separate process, Windows only). One for discovery/status, one per printer for
 * printing: a driver that blocks or crashes only takes its own worker down.
 */
const { serveWorker } = require('../workerProcess');

function toBuffer(v) {
  if (!v) return Buffer.alloc(0);
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return Buffer.from(v);
}

function run() {
  let win = null;
  serveWorker(
    {
      list: (p) => win.listPrinters(p && p.level),
      status: (p) => win.printerStatus(p.name),
      raw: (p) => win.rawPrint(p.name, toBuffer(p.data), p.doc),
      caps: (p) => win.gdiCaps(p.name),
      gdi: (p) =>
        win.gdiPrint(
          p.name,
          { width: p.image.width, height: p.image.height, gray: toBuffer(p.image.gray) },
          { doc: p.doc, mono: p.mono, longPage: p.longPage }
        ),
    },
    async () => {
      if (process.platform !== 'win32') throw new Error('The Windows spooler is only available on Windows');
      win = require('../win/winspool');
      return { ok: true };
    }
  );
}

module.exports = { run };
