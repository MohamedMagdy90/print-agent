'use strict';
/**
 * Windows printing via the spooler (winspool.drv) and GDI (gdi32.dll), called directly with koffi:
 * no PowerShell, no helper programs, no process start per job. Only loaded inside a spool worker:
 * if a driver hangs or crashes in one of these calls, the agent kills that worker only.
 */
const koffi = require('koffi');

const winspool = koffi.load('winspool.drv');
const gdi32 = koffi.load('gdi32.dll');
const kernel32 = koffi.load('kernel32.dll');

koffi.pointer('SPA_HANDLE', koffi.opaque());

const PRINTER_INFO_2W = koffi.struct('PRINTER_INFO_2W', {
  pServerName: 'str16',
  pPrinterName: 'str16',
  pShareName: 'str16',
  pPortName: 'str16',
  pDriverName: 'str16',
  pComment: 'str16',
  pLocation: 'str16',
  pDevMode: 'void *',
  pSepFile: 'str16',
  pPrintProcessor: 'str16',
  pDatatype: 'str16',
  pParameters: 'str16',
  pSecurityDescriptor: 'void *',
  Attributes: 'uint32_t',
  Priority: 'uint32_t',
  DefaultPriority: 'uint32_t',
  StartTime: 'uint32_t',
  UntilTime: 'uint32_t',
  Status: 'uint32_t',
  cJobs: 'uint32_t',
  AveragePPM: 'uint32_t',
});
const PRINTER_INFO_4W = koffi.struct('PRINTER_INFO_4W', { pPrinterName: 'str16', pServerName: 'str16', Attributes: 'uint32_t' });
koffi.struct('DOC_INFO_1W', { pDocName: 'str16', pOutputFile: 'str16', pDatatype: 'str16' });
const DOCINFOW = koffi.struct('DOCINFOW', {
  cbSize: 'int',
  lpszDocName: 'str16',
  lpszOutput: 'str16',
  lpszDatatype: 'str16',
  fwType: 'uint32_t',
});

const GetLastError = kernel32.func('uint32_t __stdcall GetLastError()');
const EnumPrintersW = winspool.func(
  'bool __stdcall EnumPrintersW(uint32_t flags, const char16_t *name, uint32_t level, void *buf, uint32_t cbBuf, _Out_ uint32_t *needed, _Out_ uint32_t *returned)'
);
const GetDefaultPrinterW = winspool.func('bool __stdcall GetDefaultPrinterW(void *buf, _Inout_ uint32_t *chars)');
const OpenPrinterW = winspool.func('bool __stdcall OpenPrinterW(const char16_t *name, _Out_ SPA_HANDLE *handle, void *defaults)');
const ClosePrinter = winspool.func('bool __stdcall ClosePrinter(SPA_HANDLE h)');
const GetPrinterW = winspool.func('bool __stdcall GetPrinterW(SPA_HANDLE h, uint32_t level, void *buf, uint32_t cbBuf, _Out_ uint32_t *needed)');
const StartDocPrinterW = winspool.func('uint32_t __stdcall StartDocPrinterW(SPA_HANDLE h, uint32_t level, DOC_INFO_1W *info)');
const StartPagePrinter = winspool.func('bool __stdcall StartPagePrinter(SPA_HANDLE h)');
const WritePrinter = winspool.func('bool __stdcall WritePrinter(SPA_HANDLE h, void *buf, uint32_t cb, _Out_ uint32_t *written)');
const EndPagePrinter = winspool.func('bool __stdcall EndPagePrinter(SPA_HANDLE h)');
const EndDocPrinter = winspool.func('bool __stdcall EndDocPrinter(SPA_HANDLE h)');
const DocumentPropertiesW = winspool.func(
  'int32_t __stdcall DocumentPropertiesW(void *hwnd, SPA_HANDLE h, const char16_t *device, void *out, void *in, uint32_t mode)'
);

const CreateDCW = gdi32.func('SPA_HANDLE __stdcall CreateDCW(const char16_t *driver, const char16_t *device, const char16_t *port, void *devmode)');
const DeleteDC = gdi32.func('bool __stdcall DeleteDC(SPA_HANDLE hdc)');
const GetDeviceCaps = gdi32.func('int __stdcall GetDeviceCaps(SPA_HANDLE hdc, int index)');
const StartDocW = gdi32.func('int __stdcall StartDocW(SPA_HANDLE hdc, DOCINFOW *info)');
const StartPage = gdi32.func('int __stdcall StartPage(SPA_HANDLE hdc)');
const EndPage = gdi32.func('int __stdcall EndPage(SPA_HANDLE hdc)');
const EndDoc = gdi32.func('int __stdcall EndDoc(SPA_HANDLE hdc)');
const AbortDoc = gdi32.func('int __stdcall AbortDoc(SPA_HANDLE hdc)');
const SetStretchBltMode = gdi32.func('int __stdcall SetStretchBltMode(SPA_HANDLE hdc, int mode)');
const SetBrushOrgEx = gdi32.func('bool __stdcall SetBrushOrgEx(SPA_HANDLE hdc, int x, int y, void *prev)');
const StretchDIBits = gdi32.func(
  'int __stdcall StretchDIBits(SPA_HANDLE hdc, int xDest, int yDest, int wDest, int hDest, int xSrc, int ySrc, int wSrc, int hSrc, void *bits, void *bmi, uint32_t usage, uint32_t rop)'
);

const PRINTER_ENUM_LOCAL = 0x2;
const PRINTER_ENUM_CONNECTIONS = 0x4;
const ATTR = { SHARED: 0x8, NETWORK: 0x10, WORK_OFFLINE: 0x400 };
const STATUS_BITS = [
  [0x1, 'paused'],
  [0x2, 'error'],
  [0x8, 'paper jam'],
  [0x10, 'paper out'],
  [0x40, 'paper problem'],
  [0x80, 'offline'],
  [0x400, 'printing'],
  [0x1000, 'not available'],
  [0x100000, 'needs attention'],
  [0x400000, 'door open'],
  [0x800000, 'server unknown'],
];
// Conditions in which nothing will come out of the printer.
const DOWN_MASK = 0x80 | 0x1000 | 0x800000 | 0x10 | 0x8 | 0x400000;
const HORZRES = 8;
const VERTRES = 10;
const LOGPIXELSX = 88;
const LOGPIXELSY = 90;
const PHYSICALWIDTH = 110;
const DM_PAPERLENGTH = 0x4;
const DM_OUT_BUFFER = 2;
const DM_IN_BUFFER = 8;
const COLORONCOLOR = 3;
const HALFTONE = 4;
const SRCCOPY = 0x00cc0020;

function winError(what) {
  const e = new Error(`${what} failed (Windows error ${GetLastError()})`);
  return e;
}

function statusText(status, attributes) {
  const words = STATUS_BITS.filter(([bit]) => status & bit).map(([, w]) => w);
  if (attributes & ATTR.WORK_OFFLINE && !words.includes('offline')) words.push('offline (use printer offline)');
  return words.length ? words.join(', ') : 'ready';
}

function describe(info, defaultName) {
  const attributes = info.Attributes >>> 0;
  const status = (info.Status || 0) >>> 0;
  return {
    name: info.pPrinterName || '',
    server: info.pServerName || '',
    share: info.pShareName || '',
    port: info.pPortName || '',
    driver: info.pDriverName || '',
    attributes,
    status,
    statusText: statusText(status, attributes),
    down: Boolean(status & DOWN_MASK) || Boolean(attributes & ATTR.WORK_OFFLINE),
    jobs: info.cJobs || 0,
    network: Boolean(attributes & ATTR.NETWORK),
    shared: Boolean(attributes & ATTR.SHARED),
    isDefault: Boolean(defaultName) && info.pPrinterName === defaultName,
  };
}

function defaultPrinter() {
  const buf = Buffer.alloc(1024);
  const chars = [512];
  if (!GetDefaultPrinterW(buf, chars)) return '';
  return buf.toString('utf16le').split('\u0000')[0];
}

function enumRaw(level) {
  const flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
  const type = level === 2 ? PRINTER_INFO_2W : PRINTER_INFO_4W;
  const size = koffi.sizeof(type);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const needed = [0];
    const returned = [0];
    EnumPrintersW(flags, null, level, null, 0, needed, returned);
    if (!needed[0]) return [];
    const bytes = needed[0] + 1024;
    // Stable native memory: the structs point at strings stored inside this same block.
    const mem = koffi.alloc('uint8_t', bytes);
    try {
      if (!EnumPrintersW(flags, null, level, mem, bytes, needed, returned)) continue; // printer added meanwhile
      const out = [];
      for (let i = 0; i < returned[0]; i += 1) out.push(koffi.decode(mem, i * size, type));
      return out;
    } finally {
      koffi.free(mem);
    }
  }
  throw winError('EnumPrinters');
}

/** All printers this Windows user can print to (local, USB, network, shared connections). */
function listPrinters(level) {
  const def = defaultPrinter();
  if (level === 4) {
    return enumRaw(4).map((i) =>
      describe({ pPrinterName: i.pPrinterName, pServerName: i.pServerName, Attributes: i.Attributes, Status: 0, cJobs: 0 }, def)
    );
  }
  return enumRaw(2).map((i) => describe(i, def));
}

function openPrinter(name) {
  const out = [null];
  if (!OpenPrinterW(name, out, null) || !out[0]) throw winError(`OpenPrinter("${name}")`);
  return out[0];
}

function printerStatus(name) {
  const h = openPrinter(name);
  try {
    const needed = [0];
    GetPrinterW(h, 2, null, 0, needed);
    if (!needed[0]) throw winError('GetPrinter');
    const bytes = needed[0] + 256;
    const mem = koffi.alloc('uint8_t', bytes);
    try {
      if (!GetPrinterW(h, 2, mem, bytes, needed)) throw winError('GetPrinter');
      return describe(koffi.decode(mem, 0, PRINTER_INFO_2W), defaultPrinter());
    } finally {
      koffi.free(mem);
    }
  } finally {
    ClosePrinter(h);
  }
}

/** Bytes straight to the printer (ESC/POS), bypassing the driver's rendering. */
function rawPrint(name, data, docName) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const h = openPrinter(name);
  try {
    let job = 0;
    // RAW for classic drivers; XPS_PASS lets raw bytes through v4 (XPS) drivers.
    for (const datatype of ['RAW', 'XPS_PASS']) {
      job = StartDocPrinterW(h, 1, { pDocName: docName || 'Softwari', pOutputFile: null, pDatatype: datatype });
      if (job) break;
    }
    if (!job) throw winError('StartDocPrinter');
    try {
      if (!StartPagePrinter(h)) throw winError('StartPagePrinter');
      let offset = 0;
      while (offset < bytes.length) {
        const chunk = bytes.subarray(offset, Math.min(offset + 65536, bytes.length));
        const written = [0];
        if (!WritePrinter(h, chunk, chunk.length, written)) throw winError('WritePrinter');
        if (!written[0]) throw new Error('WritePrinter accepted 0 bytes');
        offset += written[0];
      }
      EndPagePrinter(h);
    } finally {
      EndDocPrinter(h);
    }
    return { jobId: job, bytes: bytes.length };
  } finally {
    ClosePrinter(h);
  }
}

function readCaps(hdc) {
  return {
    horzRes: GetDeviceCaps(hdc, HORZRES),
    vertRes: GetDeviceCaps(hdc, VERTRES),
    dpiX: GetDeviceCaps(hdc, LOGPIXELSX) || 203,
    dpiY: GetDeviceCaps(hdc, LOGPIXELSY) || 203,
    physWidth: GetDeviceCaps(hdc, PHYSICALWIDTH),
  };
}

function createDC(name, devmode) {
  const hdc = CreateDCW('WINSPOOL', name, null, devmode || null);
  if (!hdc) throw winError(`CreateDC("${name}")`);
  return hdc;
}

/** Printable area of the driver's current paper. */
function gdiCaps(name) {
  const hdc = createDC(name, null);
  try {
    const caps = readCaps(hdc);
    caps.widthMm = Math.round((caps.horzRes / caps.dpiX) * 254) / 10;
    caps.receipt = (caps.physWidth / caps.dpiX) * 25.4 <= 120;
    return caps;
  } finally {
    DeleteDC(hdc);
  }
}

/**
 * Driver settings asking for a page as long as the ticket, so a roll printer prints one piece
 * instead of cutting at the driver's default page length. Drivers that ignore it get pages.
 * DEVMODEW: dmFields at offset 72, dmPaperLength (0.1 mm) at offset 80.
 */
function devModeWithLength(name, lengthTenthMm) {
  let h;
  try {
    h = openPrinter(name);
  } catch (e) {
    return null;
  }
  try {
    const size = DocumentPropertiesW(null, h, name, null, null, 0);
    if (size <= 0) return null;
    const dm = Buffer.alloc(size);
    if (DocumentPropertiesW(null, h, name, dm, null, DM_OUT_BUFFER) < 0) return null;
    dm.writeUInt32LE((dm.readUInt32LE(72) | DM_PAPERLENGTH) >>> 0, 72);
    dm.writeInt16LE(Math.max(100, Math.min(32767, Math.round(lengthTenthMm))), 80);
    const merged = Buffer.alloc(size);
    if (DocumentPropertiesW(null, h, name, merged, dm, DM_IN_BUFFER | DM_OUT_BUFFER) < 0) return dm;
    return merged;
  } catch (e) {
    return null;
  } finally {
    ClosePrinter(h);
  }
}

function grayBitmapInfo(width, height) {
  const b = Buffer.alloc(40 + 256 * 4);
  b.writeUInt32LE(40, 0);
  b.writeInt32LE(width, 4);
  b.writeInt32LE(-height, 8); // top-down rows
  b.writeUInt16LE(1, 12);
  b.writeUInt16LE(8, 14);
  b.writeUInt32LE(256, 32);
  for (let i = 0; i < 256; i += 1) {
    const o = 40 + i * 4;
    b[o] = i;
    b[o + 1] = i;
    b[o + 2] = i;
  }
  return b;
}

/** Rows y0..y1 as a DWORD-aligned 8-bit DIB, optionally thresholded to pure black/white. */
function sliceRows(gray, width, y0, y1, mono) {
  const stride = (width + 3) & ~3;
  const rows = y1 - y0;
  const out = Buffer.alloc(stride * rows, 255);
  for (let y = 0; y < rows; y += 1) {
    const src = (y0 + y) * width;
    const dst = y * stride;
    if (mono) {
      for (let x = 0; x < width; x += 1) out[dst + x] = gray[src + x] < 160 ? 0 : 255;
    } else {
      gray.copy(out, dst, src, src + width);
    }
  }
  return out;
}

/** Print a rendered ticket through the Windows driver (any printer with a driver). */
function gdiPrint(name, image, opts) {
  const options = opts || {};
  const { width, height } = image;
  const gray = Buffer.isBuffer(image.gray) ? image.gray : Buffer.from(image.gray.buffer, image.gray.byteOffset, image.gray.byteLength);

  const base = gdiCaps(name);
  const destHeight = Math.max(1, Math.round(height * (base.horzRes / width) * (base.dpiY / base.dpiX)));
  let devmode = null;
  if (destHeight > base.vertRes && options.longPage !== false) {
    devmode = devModeWithLength(name, ((destHeight / base.dpiY) * 25.4 + 12) * 10);
  }

  const hdc = createDC(name, devmode);
  let started = false;
  let pages = 0;
  try {
    const caps = readCaps(hdc);
    const mono = options.mono !== undefined ? Boolean(options.mono) : base.receipt;
    const destWidth = caps.horzRes;
    const scaleY = (destWidth / width) * (caps.dpiY / caps.dpiX);
    const rowsPerPage = Math.max(1, Math.floor(caps.vertRes / scaleY));

    const doc = StartDocW(hdc, {
      cbSize: koffi.sizeof(DOCINFOW),
      lpszDocName: options.doc || 'Softwari',
      lpszOutput: null,
      lpszDatatype: null,
      fwType: 0,
    });
    if (doc <= 0) throw winError('StartDoc');
    started = true;

    for (let y0 = 0; y0 < height; y0 += rowsPerPage) {
      const y1 = Math.min(height, y0 + rowsPerPage);
      if (StartPage(hdc) <= 0) throw winError('StartPage');
      if (mono) SetStretchBltMode(hdc, COLORONCOLOR);
      else {
        SetStretchBltMode(hdc, HALFTONE);
        SetBrushOrgEx(hdc, 0, 0, null);
      }
      const rows = y1 - y0;
      const drawn = StretchDIBits(
        hdc, 0, 0, destWidth, Math.max(1, Math.round(rows * scaleY)),
        0, 0, width, rows,
        sliceRows(gray, width, y0, y1, mono), grayBitmapInfo(width, rows), 0, SRCCOPY
      );
      if (drawn === 0) throw winError('StretchDIBits');
      if (EndPage(hdc) <= 0) throw winError('EndPage');
      pages += 1;
    }
    if (EndDoc(hdc) <= 0) throw winError('EndDoc');
    started = false;
    return { pages, longPage: Boolean(devmode), dpi: caps.dpiX, width: destWidth };
  } catch (error) {
    if (started) {
      try {
        AbortDoc(hdc);
      } catch (e) {
        /* ignore */
      }
    }
    throw error;
  } finally {
    DeleteDC(hdc);
  }
}

module.exports = { listPrinters, printerStatus, rawPrint, gdiCaps, gdiPrint, defaultPrinter };
