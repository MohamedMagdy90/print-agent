'use strict';
/**
 * Finds Chromium engines to render tickets with. Nothing to install: every Windows 10/11 PC has
 * Microsoft Edge. Order: explicit path -> bundled renderer (if a build shipped one) -> Edge -> Chrome.
 */
const fs = require('node:fs');
const path = require('node:path');
const { IS_WIN, APP_DIR } = require('../env');

function exists(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

function candidates(explicit) {
  const list = [];
  if (explicit) list.push(explicit);
  if (process.env.SPA_BROWSER) list.push(process.env.SPA_BROWSER);
  if (IS_WIN) {
    list.push(path.join(path.dirname(process.execPath), 'browser', 'chrome-headless-shell.exe'));
    list.push(path.join(APP_DIR, 'browser', 'chrome-headless-shell.exe'));
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA || '';
    list.push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    list.push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    if (local) list.push(path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    list.push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    list.push(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    if (local) list.push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    list.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    list.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  }
  return list;
}

function findBrowsers(explicit) {
  const seen = new Set();
  return candidates(explicit).filter((p) => {
    const key = IS_WIN ? String(p).toLowerCase() : p;
    if (seen.has(key) || !exists(p)) return false;
    seen.add(key);
    return true;
  });
}

function findBrowser(explicit) {
  return findBrowsers(explicit)[0] || null;
}

module.exports = { findBrowser, findBrowsers, candidates };
