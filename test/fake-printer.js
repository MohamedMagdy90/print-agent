'use strict';
/**
 * Fake network receipt printer for tests (raw TCP like port 9100). Decodes ESC/POS raster
 * (GS v 0), counts cuts and drawer kicks, and writes each job as a PNG.
 *   node test/fake-printer.js --port=19100 --out=/tmp/out
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { PNG } = require('pngjs');

function decode(buf) {
  const out = { rasters: [], cuts: 0, drawer: 0 };
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x1b && buf[i + 1] === 0x40) i += 2;
    else if (b === 0x1b && buf[i + 1] === 0x70) {
      out.drawer += 1;
      i += 5;
    } else if (b === 0x1b && buf[i + 1] === 0x64) i += 3;
    else if (b === 0x1d && buf[i + 1] === 0x56) {
      out.cuts += 1;
      i += buf[i + 2] === 0x41 || buf[i + 2] === 0x42 ? 4 : 3;
    } else if (b === 0x1d && buf[i + 1] === 0x76 && buf[i + 2] === 0x30) {
      const wb = buf[i + 4] | (buf[i + 5] << 8);
      const h = buf[i + 6] | (buf[i + 7] << 8);
      const start = i + 8;
      out.rasters.push({ widthBytes: wb, height: h, data: buf.subarray(start, start + wb * h) });
      i = start + wb * h;
    } else i += 1;
  }
  return out;
}

function toPng(rasters) {
  if (!rasters.length) return null;
  const width = rasters[0].widthBytes * 8;
  const height = rasters.reduce((n, r) => n + r.height, 0);
  const png = new PNG({ width, height });
  let y0 = 0;
  for (const r of rasters) {
    for (let y = 0; y < r.height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = r.data[y * r.widthBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 0 : 255;
        const o = ((y0 + y) * width + x) * 4;
        png.data[o] = v;
        png.data[o + 1] = v;
        png.data[o + 2] = v;
        png.data[o + 3] = 255;
      }
    }
    y0 += r.height;
  }
  return PNG.sync.write(png);
}

function start(opts) {
  fs.mkdirSync(opts.out, { recursive: true });
  let n = 0;
  const jobs = [];
  const server = net.createServer((sock) => {
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', () => {});
    sock.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (!buf.length) {
        sock.end(); // health check (connect + close): real printers print nothing either
        return;
      }
      const d = decode(buf);
      n += 1;
      // opts.png === false: load tests skip the (slow, pure-JS) PNG encoding.
      const png = opts.png === false ? null : toPng(d.rasters);
      const file = path.join(opts.out, `job-${String(n).padStart(3, '0')}.png`);
      if (png) fs.writeFileSync(file, png);
      const summary = {
        n,
        bytes: buf.length,
        width: d.rasters[0] ? d.rasters[0].widthBytes * 8 : 0,
        height: d.rasters.reduce((s, r) => s + r.height, 0),
        bands: d.rasters.length,
        cuts: d.cuts,
        drawer: d.drawer,
        file: png ? file : null,
        at: Date.now(),
      };
      jobs.push(summary);
      if (opts.onJob) opts.onJob(summary);
      sock.end();
    });
  });
  server.listen(opts.port, '127.0.0.1');
  return { server, jobs };
}

if (require.main === module) {
  const arg = (k, d) => {
    const hit = process.argv.find((a) => a.startsWith(`--${k}=`));
    return hit ? hit.split('=').slice(1).join('=') : d;
  };
  const port = Number(arg('port', '19100'));
  start({ port, out: arg('out', path.join(require('node:os').tmpdir(), `fake-printer-${port}`)), onJob: (j) => console.log(JSON.stringify(j)) });
  console.log(`fake printer on 127.0.0.1:${port}`);
}

module.exports = { start, decode, toPng };
