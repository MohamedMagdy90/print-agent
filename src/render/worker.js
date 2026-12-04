'use strict';
/**
 * Render worker (separate process). Keeps one headless Edge/Chrome warm with ready pages, so a
 * ticket renders in ~100-300 ms instead of starting a browser per job. If the browser dies this
 * process exits and the agent starts a fresh one on the next job.
 *
 * Request "render": { html, baseUrl, cssWidth, dots, output: 'escpos'|'gray', escpos, assetTimeoutMs }
 *   escpos -> Buffer of printer bytes;  gray -> { width, height, gray: Uint8Array }
 */
const { PNG } = require('pngjs');
const { IS_WIN, argValue } = require('../env');
const { serveWorker } = require('../workerProcess');
const { findBrowsers } = require('./browser');
const { launchRenderer } = require('./launch');
const { encodeRaster } = require('../escpos');

let browser = null;
let puppeteer = null;
const freePages = [];
const waiters = [];
let log = null;

const MAX_CSS_HEIGHT = 30000; // ~8 m of receipt: anything longer is a broken document
const TILE_DEVICE_PX = 8000; // stay well below Chromium's texture limit
/**
 * Dead asset hosts: when a logo/font host stops answering, every ticket would wait the full asset
 * timeout for it (4 s each, 2 at a time) and a dinner rush backs up for minutes. The host whose
 * requests were still pending is skipped for SKIP_HOST_MS: its images fail at once and tickets
 * print without them - exactly what happens after a full wait, only without the wait. Then one
 * ticket tries the host again. Uses Chrome's URL blocking, so the image cache keeps working.
 */
const SKIP_HOST_MS = 60000;
const skippedHosts = new Map(); // origin -> until (epoch ms)

function skipPatterns() {
  const now = Date.now();
  for (const [origin, until] of skippedHosts) if (until <= now) skippedHosts.delete(origin);
  return Array.from(skippedHosts.keys()).sort().map((origin) => `${origin}/*`);
}

/** Apply the current skip list to a page (only when it changed). Never fails a ticket. */
async function applySkips(page) {
  const urls = skipPatterns();
  const key = urls.join(' ');
  if (page.__skipKey === key) return;
  try {
    if (!page.__cdp) {
      page.__cdp = await page.createCDPSession();
      await page.__cdp.send('Network.enable');
    }
    await page.__cdp.send('Network.setBlockedURLs', { urls });
    page.__skipKey = key;
  } catch (e) {
    /* older engines: tickets simply wait for the asset timeout as before */
  }
}

/** After an asset timeout: remember which hosts were still loading. */
function skipPendingHosts(page) {
  const origins = new Set();
  for (const url of page.__pending.values()) {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') origins.add(u.origin);
    } catch (e) {
      /* not a URL */
    }
  }
  for (const origin of origins) {
    if (!skippedHosts.has(origin)) log.warn(`${origin} did not answer in time; tickets print without its images/fonts for ${SKIP_HOST_MS / 1000} s`);
    skippedHosts.set(origin, Date.now() + SKIP_HOST_MS);
  }
  return origins.size;
}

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

/**
 * Each render page gets its own window. Edge/Chrome's headless mode (Windows) only paints the
 * active tab of a window: a screenshot of a second tab in the same window can wait for a frame
 * that never comes ("Page.captureScreenshot timed out"). Measured on Windows Server 2022/2025 with
 * Edge 158: with tabs, 1 in ~12 rush tickets hung until its deadline and tickets queued for up to
 * 100 s. Engines that cannot open a window get a tab, as before.
 */
let ownWindows = true;
async function openPage() {
  if (ownWindows) {
    try {
      return await browser.newPage({ type: 'window' });
    } catch (error) {
      ownWindows = false;
      log.warn(`render pages share one window (${error.message})`);
    }
  }
  return browser.newPage();
}

async function newPage() {
  const page = await openPage();
  page.setDefaultTimeout(15000);
  page.on('error', () => {
    page.__broken = true;
  });
  // Requests still loading when a ticket's asset wait runs out = the hosts to skip.
  page.__pending = new Map();
  page.on('request', (r) => page.__pending.set(r, r.url()));
  page.on('requestfinished', (r) => page.__pending.delete(r));
  page.on('requestfailed', (r) => page.__pending.delete(r));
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
  if (!page || page.__broken || page.__tainted || page.isClosed()) {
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

/**
 * Fast PNG encoding (lossless, same pixels, lighter compression): ~27% less time per ticket in
 * screenshot + decode. Engines that do not support it fall back to the default once.
 */
let fastPng = true;
async function screenshot(page, options) {
  if (fastPng) {
    try {
      return await page.screenshot(Object.assign({ optimizeForSpeed: true }, options));
    } catch (error) {
      if (page.isClosed() || isTimeout(error)) throw error;
      fastPng = false;
      log.warn(`fast screenshot encoding unavailable (${error.message}); using the default`);
    }
  }
  return page.screenshot(options);
}

function isTimeout(error) {
  return error && (error.name === 'TimeoutError' || /timeout/i.test(error.message || ''));
}

async function renderOn(page, p) {
  const dots = Math.max(64, Math.min(4000, Math.round(p.dots)));
  let cssWidth = Math.max(80, Math.round(p.cssWidth));

  await page.setViewport({ width: cssWidth, height: 600, deviceScaleFactor: dots / cssWidth });
  await applySkips(page);
  page.__pending.clear();
  try {
    await page.setContent(prepareHtml(p.html, p.baseUrl), { waitUntil: 'load', timeout: p.assetTimeoutMs || 4000 });
  } catch (error) {
    if (!isTimeout(error)) throw error;
    if (!skipPendingHosts(page)) log.warn('ticket assets (logo/fonts) were slow; printing without waiting further');
    // A page whose load never finished keeps waiting on it: every later ticket on this page
    // would also take the full asset timeout, even tickets without images. Replace it after use.
    page.__tainted = true;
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
    const png = await screenshot(page, { type: 'png', clip: { x: 0, y, width: cssWidth, height: h }, captureBeyondViewport: true });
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
  // Per-ticket deadline INSIDE the browser process: a ticket that is too slow loses only its own
  // page (closed and replaced). The browser and the other tickets rendering beside it carry on.
  // The agent's process-level deadline is longer and only fires if this process stops answering.
  const limitMs = Math.max(2000, Number(p.renderTimeoutMs) || 0);
  let timer = null;
  const work = renderOn(page, p);
  work.catch(() => {}); // a late failure after the deadline is expected (its page was closed)
  try {
    result = p.renderTimeoutMs
      ? await Promise.race([
          work,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error(`ticket did not render within ${limitMs} ms`), { kind: 'render_timeout' })), limitMs);
          }),
        ])
      : await work;
  } catch (error) {
    clearTimeout(timer);
    page.__broken = true;
    await releasePage(page).catch(() => {});
    if (error.kind === 'render_timeout') throw error;
    throw Object.assign(new Error(`render failed: ${error.message}`), { kind: 'render_failed' });
  }
  clearTimeout(timer);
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
      const executables = findBrowsers(argValue('browser', ''));
      const launched = await launchRenderer({ puppeteer, executables, args: launchArgs(), log });
      browser = launched.browser;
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
      return { browser: launched.executablePath, version, pages, transport: launched.transport };
    }
  );
}

module.exports = { run, prepareHtml, decodeGray };
