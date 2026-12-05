'use strict';
/**
 * Windows auto-start and shortcuts, shared by the installer (build/sea-main.js loads this file from
 * the unpacked app) and the SYSTEM updater (repairs PCs that were installed by an older version).
 *
 *  - "Softwari Print Agent" scheduled task: starts the agent at sign-in and re-checks EVERY MINUTE,
 *    from install time on (TimeTrigger) - so an agent closed in Task Manager, killed by antivirus or
 *    crashed is back within about a minute, even before the next sign-in.
 *  - Start menu + desktop shortcuts start the agent if it is not running, then open the status page
 *    ("SoftwariPrintAgent.exe --open"). Older versions created web links (.url) that only opened
 *    http://localhost:2182 and showed nothing when the agent was closed.
 *
 * Built-in modules only (the installer loads it before anything else is available).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PRODUCT = 'Softwari Print Agent';
const TASK_NAME = 'Softwari Print Agent';
const PORT = 2182;
/** Bump when the task definition changes: older definitions are replaced by the updater. */
const TASK_REVISION = 'spa-autostart-2';

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ windowsHide: true, timeout: 60000 }, opts || {}));
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error };
}

function text(buf) {
  if (!buf) return '';
  if (typeof buf === 'string') return buf;
  // schtasks writes UTF-16 or the console code page depending on Windows version: read both
  return `${buf.toString('utf8')}\n${buf.toString('utf16le')}`;
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function taskXml(targetExe, installDir) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Softwari</Author>
    <Description>Keeps the Softwari Print Agent (localhost:${PORT}) running for every signed-in user. Re-checks every minute. [${TASK_REVISION}]</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </LogonTrigger>
    <!-- The logon repetition only starts at the next sign-in. This one also covers the time between
         installing and the next sign-in (test/windows-e2e.js: a killed supervisor stayed down). -->
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Users">
      <GroupId>S-1-5-32-545</GroupId>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Users">
    <Exec>
      <Command>"${xmlEscape(targetExe)}"</Command>
      <WorkingDirectory>${xmlEscape(installDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>`;
}

/** Create or replace the auto-start task. Returns { ok, detail }. */
function registerTask(targetExe, installDir) {
  const file = path.join(os.tmpdir(), `spa-task-${process.pid}-${Date.now()}.xml`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(targetExe, installDir), 'utf16le')]));
  const r = run('schtasks.exe', ['/Create', '/TN', TASK_NAME, '/XML', file, '/F']);
  try {
    fs.unlinkSync(file);
  } catch (e) {
    /* ignore */
  }
  if (r.code === 0) return { ok: true, detail: 'scheduled task (logon + every minute + restart on failure)' };
  return { ok: false, detail: text(r.stderr || r.stdout).trim().split(/\r?\n/)[0] || `schtasks exit ${r.code}` };
}

/** Current task definition as text, or null when there is no task. */
function queryTask() {
  const r = run('schtasks.exe', ['/Query', '/TN', TASK_NAME, '/XML']);
  return r.code === 0 ? text(r.stdout) : null;
}

/* -------------------------------------------------------------- shortcuts */

function shortcutDirs() {
  return [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
  ];
}

/** Every shortcut file this product may have created (new .lnk and the older .url web links). */
function shortcutFiles() {
  const files = [];
  for (const dir of shortcutDirs()) files.push(path.join(dir, `${PRODUCT}.lnk`), path.join(dir, `${PRODUCT}.url`));
  return files;
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * Start menu + desktop shortcuts that run "SoftwariPrintAgent.exe --open". Replaces the older .url
 * web links. Falls back to a web link only if Windows refuses to create the shortcut.
 */
function createShortcuts(targetExe, installDir) {
  const made = [];
  for (const dir of shortcutDirs()) {
    const lnk = path.join(dir, `${PRODUCT}.lnk`);
    const url = path.join(dir, `${PRODUCT}.url`);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      /* exists */
    }
    const ps = [
      '$ErrorActionPreference = "Stop"',
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(lnk)})`,
      `$s.TargetPath = ${psQuote(targetExe)}`,
      '$s.Arguments = "--open"',
      `$s.WorkingDirectory = ${psQuote(installDir)}`,
      `$s.IconLocation = ${psQuote(`${targetExe},0`)}`,
      `$s.Description = ${psQuote(`Start ${PRODUCT} if needed and open its status page`)}`,
      '$s.Save()',
    ].join('; ');
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
    if (r.code === 0 && fs.existsSync(lnk)) {
      try {
        fs.unlinkSync(url);
      } catch (e) {
        /* there was none */
      }
      made.push(lnk);
      continue;
    }
    try {
      fs.writeFileSync(url, `[InternetShortcut]\r\nURL=http://localhost:${PORT}/\r\nIconFile=${targetExe}\r\nIconIndex=0\r\n`);
      made.push(url);
    } catch (e) {
      /* optional */
    }
  }
  return made;
}

function removeShortcuts() {
  for (const file of shortcutFiles()) {
    try {
      fs.unlinkSync(file);
    } catch (e) {
      /* not there */
    }
  }
}

/**
 * Run by the SYSTEM updater on every check. PCs installed by an older version keep their old task
 * (no every-minute check before the next sign-in) and old web-link shortcuts; this brings both up to
 * date. Never creates a task on PCs that use the Run-key fallback (the task was refused there), and
 * only replaces shortcuts that exist (a deleted desktop shortcut stays deleted).
 */
function ensure(installDir, log) {
  const targetExe = path.join(installDir, 'SoftwariPrintAgent.exe');
  if (!fs.existsSync(targetExe)) return { changed: false, reason: 'not installed' };
  const result = { changed: false, task: 'ok', shortcuts: 'ok' };
  const current = queryTask();
  if (current === null) {
    result.task = 'no task (Run-key install or removed by hand): left as is';
  } else if (!current.includes(TASK_REVISION) || !current.includes('TimeTrigger')) {
    const r = registerTask(targetExe, installDir);
    result.task = r.ok ? 'upgraded: re-checks every minute from now on' : `upgrade refused: ${r.detail}`;
    result.changed = result.changed || r.ok;
    if (log) (r.ok ? log.info : log.warn)(`auto-start task ${result.task}`);
  }
  const oldLinks = shortcutDirs().filter((dir) => fs.existsSync(path.join(dir, `${PRODUCT}.url`)));
  if (oldLinks.length) {
    const made = createShortcuts(targetExe, installDir).filter((f) => f.endsWith('.lnk'));
    // createShortcuts writes both places; keep a place only if it had a shortcut before
    for (const dir of shortcutDirs()) {
      if (oldLinks.includes(dir)) continue;
      try {
        fs.unlinkSync(path.join(dir, `${PRODUCT}.lnk`));
      } catch (e) {
        /* not there */
      }
    }
    result.shortcuts = made.length ? 'replaced web links with shortcuts that start the agent' : 'could not replace the web links';
    result.changed = result.changed || made.length > 0;
    if (log) log.info(`shortcuts: ${result.shortcuts}`);
  }
  return result;
}

module.exports = {
  TASK_NAME,
  TASK_REVISION,
  taskXml,
  registerTask,
  queryTask,
  shortcutFiles,
  createShortcuts,
  removeShortcuts,
  ensure,
};
