'use strict';
/**
 * Render worker (separate process). Keeps one headless Edge/Chrome warm with ready pages, so a
 * ticket renders in ~100-300 ms instead of starting a browser per job. If the browser dies this
 * process exits and the agent starts a fresh one on the next job.
 *
 * Request "render": { html, baseUrl, cssWidth, dots, output: 'escpos'|'gray', escpos, assetTimeoutMs }
 *   escpos -> Buffer of printer bytes;  gray -> { width, height, gray: Uint8Array }
 */
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const { DATA_DIR, IS_WIN, argValue } = require('../env');
const { serveWorker } = require('../workerProcess');
const { findBrowser } = require('./browser');
const { encodeRaster } = require('../escpos');

let browser = null;
let puppeteer = null;
const freePages = [];
const waiters = [];
let log = null;

const MAX_CSS_HEIGHT = 30000; // ~8 m of receipt: anything longer is a broken document
const TILE_DEVICE_PX = 8000; // stay well below Chromium's texture limit

function launchArgs() {
  // Containers/CI without user namespaces only; Windows always keeps the sandbox.
  const noSandbox = !IS_WIN && process.env.SPA_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
  return [
    ...noSandbox,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-breakpad',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,MediaRouter,OptimizationHints,msEdgeTranslate,msSmartScreenProtection',
    // Tickets are trusted POS content; logos/fonts load whatever their CORS headers say.
    '--disable-web-security',
    '--hide-scrollbars',
    '--mute-audio',
    '--force-color-profile=srgb',
  ];
}

function cleanupOldProfiles() {
  try {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (/^renderer-profile-\d+$/.test(name)) fs.rmSync(path.join(DATA_DIR, name), { recursive: true, force: true });
    }
  } catch (e) {
    /* ignore */
  }
}

async function launch(executablePath) {
  const opts = {
    executablePath,
    headless: true,
    pipe: true,
    defaultViewport: null,
    protocolTimeout: 20000,
    timeout: 40000,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: launchArgs(),
  };
  try {
    return await puppeteer.launch(Object.assign({}, opts, { userDataDir: path.join(DATA_DIR, 'renderer-profile') }));
  } catch (error) {
    // A profile still locked by a dead renderer must not stop printing: use a private one.
    log.warn(`renderer launch failed (${String(error.message).split('\n')[0]}); retrying with a fresh profile`);
    return puppeteer.launch(Object.assign({}, opts, { userDataDir: path.join(DATA_DIR, `renderer-profile-${process.pid}`) }));
  }
}

async function newPage() {
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on('error', () => {
    page.__broken = true;
  });
  page.on('pageerror', () => {});
  try {
    await page.emulateMediaType('print');
  } catch (e) {
    /* screen media is fine */
  }
  return page;
}

function acquirePage() {
  const page = freePages.pop();
  if (page) return Promise.resolve(page);
  return new Promise((resolve) => waiters.push(resolve));
}

async function releasePage(page) {
  let next = page;
  if (!page || page.__broken || page.isClosed()) {
    try {
      if (page && !page.isClosed()) await page.close();
    } catch (e) {
      /* ignore */
    }
    next = await newPage();
  }
  const waiter = waiters.shift();
  if (waiter) waiter(next);
  else freePages.push(next);
}

function escapeAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Complete document; relative URLs resolve against the POS site that sent the job. */
function prepareHtml(html, baseUrl) {
  let doc = String(html || '');
  if (!/<html[\s>]/i.test(doc)) doc = `<!doctype html><html><head><meta charset="utf-8"></head><body>${doc}</body></html>`;
  const inject = [];
  if (baseUrl && !/<base[\s>]/i.test(doc)) inject.push(`<base href="${escapeAttr(baseUrl.replace(/\/?$/, '/'))}">`);
  inject.push('<style>html{background:#fff}</style>');
  const tag = inject.join('');
  if (/<head[^>]*>/i.test(doc)) return doc.replace(/<head[^>]*>/i, (m) => m + tag);
  return doc.replace(/<html[^>]*>/i, (m) => `${m}<head>${tag}</head>`);
}

async function measure(page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    const b = document.body;
    return {
      w: Math.max(d.scrollWidth, b ? b.scrollWidth : 0),
      h: Math.max(d.scrollHeight, b ? b.scrollHeight : 0, d.offsetHeight),
    };
  });
}

/** PNG -> grayscale rows exactly `width` wide (alpha composited on white). */
function decodeGray(pngBuffer, width) {
  const png = PNG.sync.read(pngBuffer);
  const out = Buffer.alloc(width * png.height, 255);
  const w = Math.min(width, png.width);
  const src = png.data;
  for (let y = 0; y < png.height; y += 1) {
    let si = y * png.width * 4;
    let di = y * width;
    for (let x = 0; x < w; x += 1, si += 4, di += 1) {
      const a = src[si + 3];
      let v = (src[si] * 299 + src[si + 1] * 587 + src[si + 2] * 114) / 1000;
      if (a < 255) v = (v * a + 255 * (255 - a)) / 255;
      out[di] = v;
    }
  }
  return { height: png.height, gray: out };
}

function isTimeout(error) {
  return error && (error.name === 'TimeoutError' || /timeout/i.test(error.message || ''));
}

async function renderOn(page, p) {
  const dots = Math.max(64, Math.min(4000, Math.round(p.dots)));
  let cssWidth = Math.max(80, Math.round(p.cssWidth));

  await page.setViewport({ width: cssWidth, height: 600, deviceScaleFactor: dots / cssWidth });
  try {
    await page.setContent(prepareHtml(p.html, p.baseUrl), { waitUntil: 'load', timeout: p.assetTimeoutMs || 4000 });
  } catch (error) {
    if (!isTimeout(error)) throw error;
    log.warn('ticket assets (logo/fonts) were slow; printing without waiting further');
  }
  await page
    .evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true))
    .catch(() => {});

  let size = await measure(page);
  // Wider than the paper (e.g. a 75 mm QR on 72 mm paper): shrink to fit like a print dialog,
  // instead of cutting off the right edge.
  if (p.fitWidth !== false && size.w > cssWidth + 2) {
    cssWidth = Math.min(Math.ceil(size.w), cssWidth * 2);
    await page.setViewport({ width: cssWidth, height: 600, deviceScaleFactor: dots / cssWidth });
    size = await measure(page);
  }

  const cssHeight = Math.max(1, Math.min(Math.ceil(size.h), MAX_CSS_HEIGHT));
  const dsf = dots / cssWidth;
  const tile = Math.max(200, Math.floor(TILE_DEVICE_PX / dsf));
  const chunks = [];
  let totalRows = 0;
  for (let y = 0; y < cssHeight; y += tile) {
    const h = Math.min(tile, cssHeight - y);
    const png = await page.screenshot({ type: 'png', clip: { x: 0, y, width: cssWidth, height: h }, captureBeyondViewport: true });
    const part = decodeGray(Buffer.from(png), dots);
    chunks.push(part.gray);
    totalRows += part.height;
  }
  return { width: dots, height: totalRows, gray: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks) };
}

async function render(p) {
  if (!browser || !browser.connected) throw Object.assign(new Error('renderer not connected'), { kind: 'render_failed' });
  const page = await acquirePage();
  let result;
  try {
    result = await renderOn(page, p);
  } catch (error) {
    page.__broken = true;
    await releasePage(page);
    throw Object.assign(new Error(`render failed: ${error.message}`), { kind: 'render_failed' });
  }
  await releasePage(page);
  if (p.output === 'escpos') return encodeRaster(result.gray, result.width, result.height, p.escpos || {});
  return result;
}

function run() {
  log = serveWorker(
    {
      render,
      ping: () => ({ ok: true, connected: Boolean(browser && browser.connected), free: freePages.length }),
      __shutdown: async () => {
        if (browser) await browser.close().catch(() => {});
      },
    },
    async (workerLog) => {
      log = workerLog;
      if (IS_WIN) require('../win/jobObject').killChildrenWithMe();
      puppeteer = require('puppeteer-core');
      const exe = findBrowser(argValue('browser', ''));
      if (!exe) throw new Error('No renderer found: Microsoft Edge or Google Chrome is required');
      cleanupOldProfiles();
      browser = await launch(exe);
      browser.on('disconnected', () => {
        log.error('renderer browser disconnected');
        setTimeout(() => process.exit(1), 50);
      });
      const pages = Math.max(1, Math.min(4, Number(argValue('pages', '2')) || 2));
      for (let i = 0; i < pages; i += 1) freePages.push(await newPage());
      let version = '';
      try {
        version = await browser.version();
      } catch (e) {
        /* ignore */
      }
      return { browser: exe, version, pages };
    }
  );
}

module.exports = { run, prepareHtml, decodeGray };
