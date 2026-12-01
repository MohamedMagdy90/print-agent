'use strict';
/**
 * ESC/POS output: the rendered ticket (8-bit grayscale) becomes a raster image the printer prints
 * natively. Supported by virtually every thermal receipt printer (Epson TM-T/TM-m, Xprinter,
 * Rongta, Bixolon, HPRT, Gprinter, Sewoo, Citizen, Sunmi, generic POS-80/POS-58...).
 * The image is sent in bands so cheap printers with small buffers keep up.
 */

const ESC = 0x1b;
const GS = 0x1d;

const THRESHOLDS = { light: 120, normal: 160, dark: 195 };

/** Rows that contain at least one dark pixel, so blank tails are not printed. */
function contentHeight(gray, width, height, threshold) {
  for (let y = height - 1; y >= 0; y -= 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) if (gray[row + x] < threshold) return y + 1;
  }
  return 0;
}

/** 1-bit conversion: plain threshold (crisp text) or Floyd-Steinberg (photo logos). */
function toMono(gray, width, height, opts) {
  const threshold = opts.threshold;
  const widthBytes = Math.ceil(width / 8);
  const out = Buffer.alloc(widthBytes * height);
  const dither = Boolean(opts.dither);
  const err = dither ? new Float32Array((width + 2) * 2) : null;

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    if (dither) {
      err.copyWithin(0, width + 2);
      err.fill(0, width + 2);
    }
    for (let x = 0; x < width; x += 1) {
      let v = gray[row + x];
      let black;
      if (dither) {
        v += err[x + 1];
        black = v < 128;
        const e = v - (black ? 0 : 255);
        err[x + 2] += (e * 7) / 16;
        err[width + 2 + x] += (e * 3) / 16;
        err[width + 2 + x + 1] += (e * 5) / 16;
        err[width + 2 + x + 2] += e / 16;
      } else {
        black = v < threshold;
      }
      if (black) out[y * widthBytes + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { bits: out, widthBytes };
}

/** Build the complete job. gray: width*height bytes (0 black .. 255 white). */
function encodeRaster(gray, width, height, options) {
  const opts = Object.assign(
    { darkness: 'normal', cut: true, feedLines: 4, bandRows: 128, dither: false, drawer: null },
    options || {}
  );
  const threshold = THRESHOLDS[opts.darkness] || THRESHOLDS.normal;
  const usedHeight = Math.max(1, Math.min(height, contentHeight(gray, width, height, threshold) + 8));
  const { bits, widthBytes } = toMono(gray, width, usedHeight, { threshold, dither: opts.dither });

  const parts = [Buffer.from([ESC, 0x40])]; // ESC @ initialise
  if (opts.drawer) parts.push(drawerKick(opts.drawer));
  for (let y = 0; y < usedHeight; y += opts.bandRows) {
    const rows = Math.min(opts.bandRows, usedHeight - y);
    parts.push(
      Buffer.from([GS, 0x76, 0x30, 0x00, widthBytes & 0xff, (widthBytes >> 8) & 0xff, rows & 0xff, (rows >> 8) & 0xff])
    );
    parts.push(bits.subarray(y * widthBytes, (y + rows) * widthBytes));
  }
  const feed = Math.max(0, Math.min(255, Number(opts.feedLines) || 0));
  if (feed) parts.push(Buffer.from([ESC, 0x64, feed])); // ESC d n
  if (opts.cut) parts.push(Buffer.from([GS, 0x56, 0x42, 0x00])); // GS V 66 0: feed + partial cut
  return Buffer.concat(parts);
}

/** ESC p m t1 t2: pulse the drawer connector. pin "2", "5" or "both". */
function drawerKick(pin) {
  const p2 = Buffer.from([ESC, 0x70, 0x00, 0x19, 0xfa]);
  const p5 = Buffer.from([ESC, 0x70, 0x01, 0x19, 0xfa]);
  if (String(pin) === '5') return p5;
  if (String(pin) === 'both') return Buffer.concat([p2, p5]);
  return p2;
}

/** Plain text (type "text") for printers fed raw. */
function encodeText(text, opts) {
  const o = Object.assign({ cut: true, feedLines: 4 }, opts || {});
  const body = Buffer.from(String(text || '').replace(/\r?\n/g, '\r\n'), 'latin1');
  const parts = [Buffer.from([ESC, 0x40]), body, Buffer.from('\r\n')];
  if (o.feedLines) parts.push(Buffer.from([ESC, 0x64, Math.min(255, o.feedLines)]));
  if (o.cut) parts.push(Buffer.from([GS, 0x56, 0x42, 0x00]));
  return Buffer.concat(parts);
}

module.exports = { encodeRaster, drawerKick, encodeText, THRESHOLDS };
