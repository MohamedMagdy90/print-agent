'use strict';
/** Browser boot is separate from ticket rendering: failures here cannot send paper twice. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { IS_WIN, killTree } = require('../env');

/**
 * Remove renderer profiles left in TEMP when a browser still held a file at shutdown (Windows
 * EBUSY). The renderer restarts every few hundred tickets and once a day, so over months these
 * would fill the disk of a POS PC. A folder is renamed first: Windows refuses that while any file
 * inside is open, so a profile in use is never touched. Never throws.
 */
function sweepOldProfiles(tempDir, log, maxAgeMs = 10 * 60 * 1000) {
  let names = [];
  try {
    names = fs.readdirSync(tempDir);
  } catch (e) {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!/^softwari-renderer-[A-Za-z0-9]{6}(\.old)?$/.test(name)) continue;
    const dir = path.join(tempDir, name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs < maxAgeMs) continue;
      const trash = name.endsWith('.old') ? dir : `${dir}.old`;
      if (trash !== dir) fs.renameSync(dir, trash);
      fs.rmSync(trash, { recursive: true, force: true });
      removed += 1;
    } catch (e) {
      /* in use or already gone: next start */
    }
  }
  if (removed && log) log.info(`removed ${removed} leftover renderer profile${removed === 1 ? '' : 's'}`);
  return removed;
}

function shortError(value) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 1200);
}

async function launchRenderer({
  puppeteer,
  executables,
  args,
  log,
  windows = IS_WIN,
  spawnBrowser = spawn,
  stopProcess = killTree,
  tempDir = os.tmpdir(),
  totalMs = 45000,
  attemptMs = 12000,
}) {
  if (!executables.length) throw new Error('No renderer found: install Microsoft Edge or Google Chrome');
  // Windows only: elsewhere a rename succeeds even while a browser uses the folder.
  if (IS_WIN) sweepOldProfiles(tempDir, log);

  const deadline = Date.now() + totalMs;
  const failures = [];
  // Windows named-pipe startup can fail without browser diagnostics. Prefer a randomly assigned
  // loopback-only DevTools port; no LAN listener, no fixed port and no change to browser sandbox.
  const modes = windows ? ['websocket', 'pipe'] : ['pipe', 'websocket'];

  for (const executablePath of executables.slice(0, 3)) {
    for (const transport of modes) {
      const budget = Math.min(attemptMs, deadline - Date.now());
      if (budget < 1000) break;

      // A private directory under this Windows user's TEMP avoids shared ProgramData profile
      // locks/permissions. Never delete someone else's profile or the normal Edge/Chrome profile.
      const profile = fs.mkdtempSync(path.join(tempDir, 'softwari-renderer-'));
      const stderr = [];
      let child = null;
      let connected = null;
      let timer = null;
      let cleaned = false;
      let cancelled = false;
      const controller = new AbortController();

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          fs.rmSync(profile, { recursive: true, force: true });
        } catch (e) {
          /* still closing: safe to leave a private temp folder */
        }
      };

      const stop = () => {
        if (child && child.exitCode == null) stopProcess(child.pid);
        if (!child || child.exitCode != null) cleanup();
      };

      log.info(`browser startup: ${executablePath} | transport=${transport} | profile=${profile}`);
      const started = Date.now();

      try {
        const timeout = new Promise((resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Browser startup timed out after ${budget} ms`)),
            budget,
          );
        });

        const boot = (async () => {
          if (transport === 'pipe') {
            // dumpio exposes browser startup failures to the existing worker stderr logger.
            const result = await puppeteer.launch({
              executablePath,
              headless: true,
              pipe: true,
              dumpio: true,
              userDataDir: profile,
              defaultViewport: null,
              protocolTimeout: Math.min(8000, budget),
              timeout: budget,
              handleSIGINT: false,
              handleSIGTERM: false,
              handleSIGHUP: false,
              args,
              signal: controller.signal,
            });

            child = result.process();
            if (cancelled) {
              stop();
              throw new Error('Browser startup cancelled');
            }
            if (Date.now() >= started + budget) {
              result.close().catch(() => {});
              throw new Error('Browser startup deadline exceeded');
            }
            return result;
          }

          const browserArgs = puppeteer
            .defaultArgs({ headless: true, userDataDir: profile, args })
            .filter((arg) => !arg.startsWith('--remote-debugging-'));
          browserArgs.push('--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0');

          let endpointText = '';
          const endpoint = new Promise((resolve, reject) => {
            child = spawnBrowser(executablePath, browserArgs, {
              windowsHide: true,
              stdio: ['ignore', 'ignore', 'pipe'],
              env: { ...process.env },
            });

            child.on('error', (error) => {
              cleanup();
              reject(new Error(`Browser process could not start: ${error.code || error.message}`));
            });

            child.once('exit', (code, signal) => {
              log.warn(`browser exit: ${executablePath} | code=${code} | signal=${signal || '-'}`);
              reject(new Error(`Browser exited during startup (code ${code}, signal ${signal || '-'})`));
              cleanup();
            });

            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (chunk) => {
              stderr.push(String(chunk).slice(-6000));
              while (stderr.join('').length > 6000) stderr.shift();

              endpointText = (endpointText + chunk).slice(-12000);
              const match =
                /DevTools listening on (ws:\/\/(?:127\.0\.0\.1|localhost):\d+\/devtools\/browser\/[a-zA-Z0-9-]+)/.exec(
                  endpointText,
                );
              if (match) resolve(match[1]);
            });
          });

          const browserWSEndpoint = await endpoint;
          if (cancelled) throw new Error('Browser startup cancelled');

          return puppeteer.connect({
            browserWSEndpoint,
            defaultViewport: null,
            protocolTimeout: Math.min(8000, budget),
          });
        })();

        const ready = boot.then(async (result) => {
          if (cancelled) {
            result.close().catch(() => {});
            stop();
            throw new Error('Browser startup cancelled');
          }

          connected = result;
          child = child || result.process?.();

          const version = await result.version();
          if (cancelled) {
            result.close().catch(() => {});
            stop();
            throw new Error('Browser startup cancelled');
          }

          return version;
        });

        const version = await Promise.race([ready, timeout]);
        clearTimeout(timer);

        log.info(`browser ready: ${version || 'Chromium'} | ${executablePath} | transport=${transport}`);
        connected.once('disconnected', () => {
          stop();
        });

        return { browser: connected, executablePath, transport, version };
      } catch (error) {
        cancelled = true;
        controller.abort();
        clearTimeout(timer);

        if (connected) connected.close().catch(() => {});
        stop();

        const detail = shortError(
          stderr.join('').replace(/DevTools listening on [^\s]+/g, '').trim(),
        );
        const message = `${shortError(error.message)}${detail ? `; browser stderr: ${detail}` : ''}`;
        log.warn(`browser startup failed: ${executablePath} | transport=${transport} | ${message}`);
        failures.push(`${path.basename(executablePath)} (${transport}): ${message}`);
      }
    }

    if (Date.now() >= deadline) break;
  }

  throw new Error(
    `Receipt renderer could not start. ${failures.join(' | ').slice(0, 3500)}. Check browser policy/security history; the printer driver was not used.`,
  );
}

module.exports = { launchRenderer, shortError, sweepOldProfiles };
