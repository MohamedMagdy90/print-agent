'use strict';
/**
 * Entry point embedded in the single executable (Node SEA).
 *
 * The same binary is the installer, the agent and the uninstaller:
 *   SoftwariPrintAgentSetup.exe            -> one-click install (asks for admin once)
 *   SoftwariPrintAgentSetup.exe /S         -> silent install (remote deployment)
 *   <install dir>\SoftwariPrintAgent.exe   -> supervisor (started by Windows at logon)
 *   SoftwariPrintAgent.exe --role=...      -> internal worker roles
 *   SoftwariPrintAgent.exe --uninstall     -> remove (also from "Apps & features")
 *   any --extract=<dir>                    -> portable copy without installing (support/testing)
 *
 * Built-in modules only: the app itself is unpacked from the embedded payload.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const PRODUCT = 'Softwari Print Agent';
const TASK_NAME = 'Softwari Print Agent';
const UPDATER_TASK = 'Softwari Print Agent Updater';
const EXE_NAME = 'SoftwariPrintAgent.exe';
const UNINSTALL_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SoftwariPrintAgent';
const PORT = 2182;
const IS_WIN = process.platform === 'win32';

const exe = process.execPath;
const exeDir = path.dirname(exe);
const args = process.argv.slice(1).filter((a) => a !== exe);
const lower = args.map((a) => String(a).toLowerCase());
const has = (...names) => names.some((n) => lower.includes(n));
const argValue = (name) => {
  const hit = args.find((a) => String(a).startsWith(`--${name}=`));
  return hit ? String(hit).slice(name.length + 3) : null;
};
/** Active app folder: current.txt names it (app-<version>); older installs used "app". */
function pointedAppDir() {
  try {
    const name = fs.readFileSync(path.join(exeDir, 'current.txt'), 'utf8').trim();
    if (/^app(-[\w.-]+)?$/.test(name) && fs.existsSync(path.join(exeDir, name, 'src', 'main.js'))) return path.join(exeDir, name);
  } catch (e) {
    /* legacy layout */
  }
  return path.join(exeDir, 'app');
}
/** The app's own folder rules (src/appdirs.js, built-ins only) from an unpacked copy, or null. */
function loadAppdirs(appDir) {
  const file = path.join(appDir, 'src', 'appdirs.js');
  if (!fs.existsSync(file)) return null;
  try {
    return createRequire(file)(file);
  } catch (e) {
    return null;
  }
}
/** Start from the pointed folder if complete, else from the newest complete copy next to it. */
function currentAppDir() {
  const pointed = pointedAppDir();
  const ad = loadAppdirs(pointed);
  if (!ad) return pointed;
  try {
    return ad.bestAppDir(exeDir);
  } catch (e) {
    return pointed;
  }
}
const appMain = path.join(currentAppDir(), 'src', 'main.js');
const silent = has('/s', '/silent', '--silent', '/quiet', '/verysilent');

/* ------------------------------------------------------------------ helpers */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function out(line) {
  if (!silent) {
    try {
      process.stdout.write(`${line}\n`);
    } catch (e) {
      /* no console */
    }
  }
}

function run(cmd, cmdArgs, opts) {
  const r = spawnSync(cmd, cmdArgs, Object.assign({ windowsHide: true, encoding: 'utf8', timeout: 120000 }, opts || {}));
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

function payload() {
  const sea = require('node:sea');
  const buf = zlib.gunzipSync(Buffer.from(sea.getAsset('payload')));
  if (buf.toString('latin1', 0, 8) !== 'SPAPACK1') throw new Error('installer payload is damaged; download the setup again');
  const len = buf.readUInt32LE(8);
  const index = JSON.parse(buf.toString('utf8', 12, 12 + len));
  return { buf, index, start: 12 + len };
}

/** Unpack the app into dest (dest/app/...). */
function unpack(dest) {
  const { buf, index, start } = payload();
  const root = path.resolve(dest);
  let off = start;
  for (const f of index.files) {
    const target = path.resolve(root, f.p);
    if (!target.startsWith(root + path.sep)) throw new Error(`unsafe path in payload: ${f.p}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf.subarray(off, off + f.s));
    off += f.s;
  }
  return index;
}

/** PE header: 2 = Windows GUI (no console window), 3 = console. */
function setSubsystem(file, subsystem) {
  const fd = fs.openSync(file, 'r+');
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, head.length, 0);
    const pe = head.readUInt32LE(0x3c);
    if (head.readUInt32LE(pe) !== 0x00004550) throw new Error('not a PE file');
    const b = Buffer.alloc(2);
    b.writeUInt16LE(subsystem, 0);
    fs.writeSync(fd, b, 0, 2, pe + 24 + 68);
  } finally {
    fs.closeSync(fd);
  }
}

function isAdmin() {
  return run('net', ['session']).code === 0;
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function relaunchElevated() {
  const list = args.length ? ` -ArgumentList ${args.map((a) => psQuote(a)).join(',')}` : '';
  const r = run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Start-Process -FilePath ${psQuote(exe)}${list} -Verb RunAs`]);
  if (r.code !== 0) {
    out('');
    out('  Administrator permission is needed to install the print agent.');
    out('  Please run the setup again and click "Yes".');
    return pause(1);
  }
  process.exit(0);
}

function pause(code) {
  if (silent || !process.stdin.isTTY) process.exit(code);
  out('');
  out('  Press any key to close...');
  try {
    process.stdin.setRawMode(true);
  } catch (e) {
    /* ignore */
  }
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(code));
  setTimeout(() => process.exit(code), 120000);
}

function messageBox(text) {
  if (silent) return;
  run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(${psQuote(text)}, ${psQuote(PRODUCT)}) | Out-Null`,
  ]);
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function agentAlive() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch(`http://127.0.0.1:${PORT}/me`, { signal: ctrl.signal });
    clearTimeout(t);
    const j = await r.json();
    return j && j.status === 'success' && /Softwari/i.test(j.agent || '') ? j : null;
  } catch (e) {
    return null;
  }
}

/* --------------------------------------------- replace the previous agent */

const REPLACE_OLD_PS = String.raw`
param([string]$Ours, [string]$BackupFile, [string]$BackupDir)
$ErrorActionPreference = 'SilentlyContinue'
$port = ${PORT}
$result = [ordered]@{ found = $false; actions = @(); removed = @() }
$generic = @('node.exe','java.exe','javaw.exe','python.exe','pythonw.exe','cmd.exe','powershell.exe','wscript.exe','cscript.exe','electron.exe','explorer.exe','svchost.exe')
$pids = @()
try { $pids = @(Get-NetTCPConnection -LocalPort $port -State Listen | Select-Object -ExpandProperty OwningProcess -Unique) } catch {}
if ($pids.Count -eq 0) {
  $pids = @(netstat -ano -p TCP | Select-String (":" + $port + "\s+\S+\s+LISTENING\s+(\d+)") | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Unique)
}
foreach ($procId in $pids) {
  $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $procId)
  if (-not $p) { continue }
  $path = [string]$p.ExecutablePath
  if ($path -and $Ours -and $path.StartsWith($Ours, [StringComparison]::OrdinalIgnoreCase)) { continue }
  $result.found = $true
  $name = [IO.Path]::GetFileName($path)
  $result.actions += ("old agent: " + $p.Name + " (pid " + $procId + ") " + $path)
  $safe = $path -and -not ($generic -contains $name.ToLower())
  if ($safe) {
    Get-CimInstance Win32_Service | Where-Object { $_.PathName -and $_.PathName.ToLower().Contains($path.ToLower()) } | ForEach-Object {
      Stop-Service -Name $_.Name -Force
      Set-Service -Name $_.Name -StartupType Disabled
      $result.actions += ("disabled service " + $_.Name)
      $result.removed += @{ type = 'service'; name = $_.Name; startMode = $_.StartMode }
    }
  }
  taskkill /PID $procId /T /F | Out-Null
  if (-not $safe) { $result.actions += "autostart left untouched (generic program name)"; continue }
  $keys = @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')
  Get-ChildItem Registry::HKEY_USERS | ForEach-Object { $keys += ("Registry::" + $_.Name + "\Software\Microsoft\Windows\CurrentVersion\Run") }
  foreach ($k in $keys) {
    $props = Get-ItemProperty -Path $k
    if (-not $props) { continue }
    foreach ($prop in $props.PSObject.Properties) {
      if ($prop.Name -like 'PS*') { continue }
      $v = [string]$prop.Value
      if ($v.ToLower().Contains($path.ToLower())) {
        Remove-ItemProperty -Path $k -Name $prop.Name
        $result.actions += ("removed autostart " + $prop.Name)
        $result.removed += @{ type = 'run'; key = $k; name = $prop.Name; value = $v }
      }
    }
  }
  $shell = New-Object -ComObject WScript.Shell
  $dirs = @(Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\StartUp')
  Get-ChildItem 'C:\Users' -Directory | ForEach-Object { $dirs += (Join-Path $_.FullName 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup') }
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  foreach ($d in $dirs) {
    Get-ChildItem -Path $d -Filter *.lnk | ForEach-Object {
      $t = [string]$shell.CreateShortcut($_.FullName).TargetPath
      if ($t -and $t.ToLower() -eq $path.ToLower()) {
        Move-Item -Path $_.FullName -Destination (Join-Path $BackupDir $_.Name) -Force
        $result.actions += ("moved startup shortcut " + $_.Name)
        $result.removed += @{ type = 'shortcut'; from = $_.FullName }
      }
    }
  }
  Get-ScheduledTask | Where-Object { $_.TaskName -ne '${TASK_NAME}' -and ($_.Actions | Where-Object { $_.Execute -and $_.Execute.Trim('"').ToLower() -eq $path.ToLower() }) } | ForEach-Object {
    Disable-ScheduledTask -TaskName $_.TaskName -TaskPath $_.TaskPath | Out-Null
    $result.actions += ("disabled task " + $_.TaskName)
    $result.removed += @{ type = 'task'; name = $_.TaskName; path = $_.TaskPath }
  }
}
if ($result.found) { ($result | ConvertTo-Json -Depth 5) | Set-Content -Path $BackupFile -Encoding UTF8 }
$result | ConvertTo-Json -Depth 5 -Compress
`;

function replaceOldAgent(installDir, dataDir) {
  const script = path.join(os.tmpdir(), `spa-replace-${process.pid}.ps1`);
  fs.writeFileSync(script, `\uFEFF${REPLACE_OLD_PS}`, 'utf8');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const r = run('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    '-Ours',
    installDir,
    '-BackupFile',
    path.join(dataDir, `old-agent-backup-${stamp}.json`),
    '-BackupDir',
    path.join(dataDir, `old-agent-backup-${stamp}`),
  ]);
  try {
    fs.unlinkSync(script);
  } catch (e) {
    /* ignore */
  }
  const line = r.stdout.trim().split(/\r?\n/).pop() || '{}';
  try {
    return JSON.parse(line);
  } catch (e) {
    return { found: false, actions: [], error: r.stderr.trim() };
  }
}

/* ------------------------------------------------------------- the task */

function taskXml(targetExe, installDir) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Softwari</Author>
    <Description>Keeps the Softwari Print Agent (localhost:${PORT}) running for every signed-in user. Re-checks every minute.</Description>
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

function registerTask(targetExe, installDir) {
  const file = path.join(os.tmpdir(), `spa-task-${process.pid}.xml`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(targetExe, installDir), 'utf16le')]));
  const r = run('schtasks.exe', ['/Create', '/TN', TASK_NAME, '/XML', file, '/F']);
  try {
    fs.unlinkSync(file);
  } catch (e) {
    /* ignore */
  }
  if (r.code === 0) return 'scheduled task (logon + every minute + restart on failure)';
  // Locked-down PCs: fall back to the classic Run key; the supervisor still self-heals the agent.
  run('reg.exe', ['add', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'SoftwariPrintAgent', '/t', 'REG_SZ', '/d', `"${targetExe}"`, '/f']);
  return `Run key (scheduled task refused: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]})`;
}

function updaterTaskXml(targetExe, installDir) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Softwari</Author>
    <Description>Installs signed Softwari Print Agent updates (startup, logon, every 6 hours).</Description>
    <SecurityDescriptor>D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;BU)</SecurityDescriptor>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger><Enabled>true</Enabled><Delay>PT2M</Delay></BootTrigger>
    <LogonTrigger><Enabled>true</Enabled><Delay>PT3M</Delay></LogonTrigger>
    <CalendarTrigger>
      <StartBoundary>2026-01-01T03:30:00</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition><Interval>PT6H</Interval><Duration>P1D</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="System">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="System">
    <Exec>
      <Command>"${xmlEscape(targetExe)}"</Command>
      <Arguments>--role=updater</Arguments>
      <WorkingDirectory>${xmlEscape(installDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>`;
}

function registerUpdaterTask(targetExe, installDir) {
  const file = path.join(os.tmpdir(), `spa-updater-task-${process.pid}.xml`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(updaterTaskXml(targetExe, installDir), 'utf16le')]));
  const r = run('schtasks.exe', ['/Create', '/TN', UPDATER_TASK, '/XML', file, '/F']);
  try {
    fs.unlinkSync(file);
  } catch (e) {
    /* ignore */
  }
  return r.code === 0 ? 'on (signed, every 6 hours)' : `not set up: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]}`;
}

function registerUninstall(targetExe, installDir, version) {
  const add = (name, type, value) => run('reg.exe', ['add', UNINSTALL_KEY, '/v', name, '/t', type, '/d', String(value), '/f']);
  add('DisplayName', 'REG_SZ', PRODUCT);
  add('DisplayVersion', 'REG_SZ', version);
  add('Publisher', 'REG_SZ', 'Softwari');
  add('InstallLocation', 'REG_SZ', installDir);
  add('DisplayIcon', 'REG_SZ', `${targetExe},0`);
  add('UninstallString', 'REG_SZ', `"${targetExe}" --uninstall`);
  add('QuietUninstallString', 'REG_SZ', `"${targetExe}" --uninstall /S`);
  add('URLInfoAbout', 'REG_SZ', `http://localhost:${PORT}/`);
  add('NoModify', 'REG_DWORD', 1);
  add('NoRepair', 'REG_DWORD', 1);
}

/** "Softwari Print Agent" shortcuts (Start menu + desktop) that open the status page. */
function shortcutPaths() {
  const programs = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const desktop = path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
  return [path.join(programs, `${PRODUCT}.url`), path.join(desktop, `${PRODUCT}.url`)];
}

function createShortcuts(targetExe) {
  const body = `[InternetShortcut]\r\nURL=http://localhost:${PORT}/\r\nIconFile=${targetExe}\r\nIconIndex=0\r\n`;
  for (const file of shortcutPaths()) {
    try {
      fs.writeFileSync(file, body);
    } catch (e) {
      /* optional */
    }
  }
}

/* --------------------------------------------------------------- install */

async function install() {
  if (!IS_WIN) {
    out('The installer runs on Windows. Use --extract=<dir> for a portable copy.');
    process.exit(1);
  }
  if (!isAdmin()) return relaunchElevated();

  const installDir = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', PRODUCT);
  const dataDir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'SoftwariPrintAgent');
  const targetExe = path.join(installDir, EXE_NAME);
  let version = '';
  const step = async (label, fn) => {
    if (!silent) process.stdout.write(`  ${label.padEnd(44, '.')} `);
    const res = await fn();
    out(typeof res === 'string' && res ? res : 'done');
    return res;
  };

  try {
    out('');
    out(`  ${PRODUCT} - setup`);
    out(`  ${'-'.repeat(52)}`);

    await step('Stopping the previous version', async () => {
      run('schtasks.exe', ['/End', '/TN', UPDATER_TASK]);
      run('schtasks.exe', ['/End', '/TN', TASK_NAME]);
      run('taskkill.exe', ['/F', '/T', '/IM', EXE_NAME, '/FI', `PID ne ${process.pid}`]);
      await sleep(1200);
    });

    fs.mkdirSync(dataDir, { recursive: true });
    await step('Replacing the old print agent (port 2182)', async () => {
      const r = replaceOldAgent(installDir, dataDir);
      if (!r.found) return 'none found';
      return `stopped${r.removed && r.removed.length ? `, ${r.removed.length} autostart entr${r.removed.length === 1 ? 'y' : 'ies'} disabled` : ''}`;
    });

    await step('Installing files', async () => {
      fs.mkdirSync(installDir, { recursive: true });
      const staging = path.join(installDir, `app.new-${process.pid}`);
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging, { recursive: true });
      const index = unpack(staging);
      version = index.version || '';
      // Side-by-side version folders; current.txt names the active one. The folder in use is never
      // deleted or overwritten in place (a reinstall of the same version gets a fresh folder), the
      // new copy is verified complete before the switch, and old folders are removed only when
      // nothing inside them is in use any more.
      const ad = loadAppdirs(path.join(staging, 'app'));
      if (!ad) throw new Error('installer payload is damaged (src/appdirs.js missing); download the setup again');
      const appName = ad.place(installDir, path.join(staging, 'app'), version);
      ad.setCurrent(installDir, appName);
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch (e) {
        /* removed on the next install/update */
      }
      ad.cleanup(installDir, [appName]);
      const tmpExe = `${targetExe}.new`;
      fs.copyFileSync(exe, tmpExe);
      setSubsystem(tmpExe, 2); // runs without a console window
      // A program file that is still running can be renamed on Windows (not deleted): move it aside
      // (removed by a later cleanup), then put the new one in place - with retries for scanners.
      if (fs.existsSync(targetExe)) ad.renameRetry(targetExe, `${targetExe}.old-${Date.now()}`);
      ad.renameRetry(tmpExe, targetExe);
      return `v${version}`;
    });

    await step('Preparing settings folder', async () => {
      run('icacls.exe', [dataDir, '/grant', '*S-1-5-32-545:(OI)(CI)M', '/T', '/Q']);
    });

    await step('Auto-start and self-healing', async () => registerTask(targetExe, installDir));
    await step('Automatic updates', async () => registerUpdaterTask(targetExe, installDir));

    await step('Starting the agent', async () => {
      // explorer.exe launches it as the signed-in user (not elevated), like a normal logon start.
      spawn('explorer.exe', [targetExe], { detached: true, stdio: 'ignore' }).unref();
      await sleep(800);
      run('schtasks.exe', ['/Run', '/TN', TASK_NAME]);
    });

    const alive = await step('Checking that it answers', async () => {
      for (let i = 0; i < 90; i += 1) {
        const me = await agentAlive();
        if (me) return `ok (${me.printers} printer${me.printers === 1 ? '' : 's'} found)`;
        await sleep(500);
      }
      return 'not yet';
    });

    registerUninstall(targetExe, installDir, version);
    createShortcuts(targetExe);

    out('');
    if (/^ok/.test(alive)) {
      out('  Installed. The status page opens now: use "Test print" on each printer.');
      out(`  Status page any time: desktop / Start menu shortcut "${PRODUCT}", or http://localhost:${PORT}/`);
      if (!silent) spawn('explorer.exe', [`http://localhost:${PORT}/`], { detached: true, stdio: 'ignore' }).unref();
      if (!silent) await sleep(6000);
      process.exit(0);
    }
    out('  Installed, but the agent did not answer yet.');
    out(`  It retries on its own. Check http://localhost:${PORT}/ in a minute, or the logs in ${path.join(dataDir, 'logs')}`);
    return pause(2);
  } catch (error) {
    out('');
    out(`  Setup failed: ${error.message}`);
    out(`  Nothing was removed. Logs: ${path.join(dataDir, 'logs')}`);
    return pause(1);
  }
}

/* ------------------------------------------------------------- uninstall */

async function uninstall() {
  if (!IS_WIN) process.exit(1);
  if (!isAdmin()) return relaunchElevated();
  run('schtasks.exe', ['/End', '/TN', UPDATER_TASK]);
  run('schtasks.exe', ['/Delete', '/TN', UPDATER_TASK, '/F']);
  run('schtasks.exe', ['/End', '/TN', TASK_NAME]);
  run('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F']);
  run('reg.exe', ['delete', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'SoftwariPrintAgent', '/f']);
  run('taskkill.exe', ['/F', '/T', '/IM', EXE_NAME, '/FI', `PID ne ${process.pid}`]);
  run('reg.exe', ['delete', UNINSTALL_KEY, '/f']);
  for (const file of shortcutPaths()) {
    try {
      fs.unlinkSync(file);
    } catch (e) {
      /* ignore */
    }
  }
  // The running exe cannot delete itself: remove the folder right after we exit. Verbatim: Node
  // would otherwise escape the quotes as \" which cmd.exe does not understand, and the folder
  // (~250 MB) stayed behind (found by test/windows-e2e.js).
  spawn('cmd.exe', ['/d', '/c', `ping 127.0.0.1 -n 4 >nul & rmdir /s /q "${exeDir}"`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    windowsVerbatimArguments: true,
  }).unref();
  messageBox(`${PRODUCT} was removed. Settings and logs stay in C:\\ProgramData\\SoftwariPrintAgent.`);
  process.exit(0);
}

/* --------------------------------------------------------------- dispatch */

function runApp() {
  createRequire(appMain)(appMain);
}

const extractTo = argValue('extract');
if (args.some((a) => String(a).startsWith('--role='))) {
  runApp();
} else if (has('--uninstall', '/uninstall')) {
  uninstall();
} else if (extractTo) {
  const dir = path.resolve(extractTo);
  fs.mkdirSync(dir, { recursive: true });
  const index = unpack(dir);
  const copy = path.join(dir, IS_WIN ? EXE_NAME : 'SoftwariPrintAgent');
  fs.copyFileSync(exe, copy);
  if (!IS_WIN) fs.chmodSync(copy, 0o755);
  out(`extracted v${index.version} (${index.files.length} files) to ${dir}`);
} else if (fs.existsSync(appMain) && !has('--install', '/install')) {
  runApp(); // installed copy: supervisor
} else {
  install();
}
