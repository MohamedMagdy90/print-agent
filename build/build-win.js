'use strict';
/**
 * Builds the one-file installer from any OS (Linux, macOS or Windows):
 *
 *   node build/build-win.js                      -> <out>/SoftwariPrintAgentSetup.exe (+ .zip)
 *   node build/build-win.js --target=linux-arm64 -> <out>/SoftwariPrintAgent-linux-arm64 (test build)
 *   options: --out=<dir> (default $TMPDIR/spa-dist)  --cache=<dir> (downloads)
 *            --version=<x.y.z> (override package.json)  --src=<dir> (build another source tree)
 *
 * Steps: stage app + production deps -> prune to the target platform -> pack -> SEA blob ->
 * inject into the matching Node runtime (version = this Node's version) -> zip.
 * Everything heavy happens in the temp folder, never in the source tree.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const arg = (k, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : d;
};
const TARGET = arg('target', 'win-x64');
const SRC = path.resolve(arg('src', ROOT));
const VERSION_OVERRIDE = arg('version', '');
const NODE_VERSION = process.versions.node;
const OUT = path.resolve(arg('out', path.join(os.tmpdir(), 'spa-dist')));
const CACHE = path.resolve(arg('cache', path.join(os.tmpdir(), 'spa-build-cache')));
const WORK = path.join(os.tmpdir(), `spa-build-${TARGET}`);
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const IS_WIN_TARGET = TARGET.startsWith('win');

function sh(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit', shell: process.platform === 'win32' }, opts || {}));
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status})`);
  return r;
}

function log(s) {
  process.stdout.write(`[build] ${s}\n`);
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function walk(dir, fn) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (fn(p, e) === false) continue;
    if (e.isDirectory()) walk(p, fn);
  }
}

/* ------------------------------------------------------------- 1. stage */

function stage() {
  fs.rmSync(WORK, { recursive: true, force: true });
  const app = path.join(WORK, 'app');
  fs.mkdirSync(app, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'));
  if (VERSION_OVERRIDE) pkg.version = VERSION_OVERRIDE;
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  copyDir(path.join(SRC, 'src'), path.join(app, 'src'));
  log('installing production dependencies');
  const hasBun = spawnSync('bun', ['--version'], { shell: process.platform === 'win32' }).status === 0;
  if (hasBun) sh('bun', ['install', '--production', '--no-save'], { cwd: app });
  else sh('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: app });
  return app;
}

/* ------------------------------------------------------------- 2. prune */

const JUNK_DIRS = new Set(['test', 'tests', '__tests__', 'docs', 'doc', 'example', 'examples', '.github', 'coverage', 'benchmark', 'benchmarks']);
const JUNK_FILE = /\.(md|markdown|map|tsbuildinfo|ts|mts|cts)$|^(CHANGELOG|HISTORY|AUTHORS|CONTRIBUTING)/i;

function prune(app) {
  const nm = path.join(app, 'node_modules');
  const [plat, arch] = IS_WIN_TARGET ? ['win32', TARGET.split('-')[1]] : ['linux', TARGET.split('-')[1]];
  const kb = path.join(nm, 'koffi', 'build', 'koffi');
  for (const d of fs.readdirSync(kb)) if (d !== `${plat}_${arch}`) fs.rmSync(path.join(kb, d), { recursive: true, force: true });
  if (!fs.existsSync(path.join(kb, `${plat}_${arch}`, 'koffi.node'))) throw new Error(`koffi has no prebuilt binary for ${plat}_${arch}`);
  for (const d of ['src', 'vendor', 'doc', 'lib']) fs.rmSync(path.join(nm, 'koffi', d), { recursive: true, force: true });
  // We load the CommonJS builds; the ES-module copies are dead weight.
  for (const pkg of ['puppeteer-core', '@puppeteer/browsers']) {
    if (fs.existsSync(path.join(nm, pkg, 'lib', 'cjs'))) fs.rmSync(path.join(nm, pkg, 'lib', 'esm'), { recursive: true, force: true });
  }
  fs.rmSync(path.join(nm, 'puppeteer-core', 'lib', 'es5-iife'), { recursive: true, force: true });
  fs.rmSync(path.join(nm, '.bin'), { recursive: true, force: true });
  walk(nm, (p, e) => {
    if (e.isDirectory() && JUNK_DIRS.has(e.name.toLowerCase())) {
      fs.rmSync(p, { recursive: true, force: true });
      return false;
    }
    if (e.isFile() && JUNK_FILE.test(e.name)) fs.rmSync(p, { force: true });
    return true;
  });
}

/* -------------------------------------------------------------- 3. pack */

function pack(app) {
  const files = [];
  walk(app, (p, e) => {
    if (e.isFile()) files.push(p);
    return true;
  });
  files.sort();
  const index = { version: require(path.join(app, 'package.json')).version, files: [] };
  const bodies = files.map((f) => {
    const data = fs.readFileSync(f);
    index.files.push({ p: path.relative(WORK, f).split(path.sep).join('/'), s: data.length });
    return data;
  });
  const json = Buffer.from(JSON.stringify(index));
  const head = Buffer.alloc(12);
  head.write('SPAPACK1', 0, 'latin1');
  head.writeUInt32LE(json.length, 8);
  const raw = Buffer.concat([head, json, ...bodies]);
  const gz = zlib.gzipSync(raw, { level: 9 });
  const file = path.join(WORK, 'payload.gz');
  fs.writeFileSync(file, gz);
  log(`payload: ${index.files.length} files, ${(raw.length / 1048576).toFixed(1)} MB -> ${(gz.length / 1048576).toFixed(1)} MB`);
  return file;
}

/* ------------------------------------------------------------ 4. runtime */

/** fetch with 3 attempts: build machines and CI runners have network hiccups. */
async function fetchRetry(url) {
  let last;
  for (let i = 1; i <= 3; i += 1) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
      return r;
    } catch (error) {
      last = error;
      log(`download attempt ${i} failed (${error.message}); retrying`);
      await new Promise((res) => setTimeout(res, 3000 * i));
    }
  }
  throw last;
}

async function download(url, dest) {
  if (fs.existsSync(dest)) return dest;
  log(`downloading ${url}`);
  const r = await fetchRetry(url);
  fs.writeFileSync(`${dest}.part`, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(`${dest}.part`, dest);
  return dest;
}

async function runtime() {
  fs.mkdirSync(CACHE, { recursive: true });
  if (!IS_WIN_TARGET) {
    if (TARGET !== `linux-${process.arch}`) throw new Error(`linux test builds must match this machine (${process.arch})`);
    return process.execPath;
  }
  const name = `node-v${NODE_VERSION}-${TARGET}`;
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const zip = await download(`${base}/${name}.zip`, path.join(CACHE, `${name}.zip`));
  const sums = await (await fetchRetry(`${base}/SHASUMS256.txt`)).text();
  const want = (sums.split('\n').find((l) => l.endsWith(`  ${name}.zip`)) || '').split(' ')[0];
  const got = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  if (!want || want !== got) {
    fs.rmSync(zip, { force: true });
    throw new Error('Node runtime checksum mismatch; download removed, run again');
  }
  const exe = path.join(CACHE, `${name}.exe`);
  if (!fs.existsSync(exe)) {
    if (process.platform === 'win32') sh('tar', ['-xf', zip, '-C', CACHE, `${name}/node.exe`]);
    else sh('unzip', ['-o', '-q', zip, `${name}/node.exe`, '-d', CACHE]);
    fs.renameSync(path.join(CACHE, name, 'node.exe'), exe);
  }
  log(`runtime: ${name} (sha256 verified)`);
  return exe;
}

/** Remove the Authenticode signature (injection would invalidate it anyway). */
function stripSignature(file) {
  const buf = fs.readFileSync(file);
  const pe = buf.readUInt32LE(0x3c);
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const secOff = dirs + 4 * 8;
  const at = buf.readUInt32LE(secOff);
  const size = buf.readUInt32LE(secOff + 4);
  buf.writeUInt32LE(0, opt + 64); // checksum (not checked for user-mode executables)
  buf.writeUInt32LE(0, secOff);
  buf.writeUInt32LE(0, secOff + 4);
  const end = at && size && at + size === buf.length ? at : buf.length;
  fs.writeFileSync(file, buf.subarray(0, end));
}

/* --------------------------------------------------------------- main */

async function main() {
  log(`target ${TARGET}, node ${NODE_VERSION}`);
  const app = stage();
  prune(app);
  const payloadFile = pack(app);

  const cfgFile = path.join(WORK, 'sea-config.json');
  const blob = path.join(WORK, 'sea.blob');
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      main: path.join(ROOT, 'build', 'sea-main.js'),
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      assets: { payload: payloadFile },
    })
  );
  sh(process.execPath, ['--experimental-sea-config', cfgFile]);

  const base = await runtime();
  fs.mkdirSync(OUT, { recursive: true });
  const outFile = path.join(OUT, IS_WIN_TARGET ? 'SoftwariPrintAgentSetup.exe' : `SoftwariPrintAgent-${TARGET}`);
  fs.copyFileSync(base, outFile);
  fs.chmodSync(outFile, 0o755);
  if (IS_WIN_TARGET) stripSignature(outFile);
  const runner = spawnSync('bun', ['--version'], { shell: process.platform === 'win32' }).status === 0 ? ['bunx', []] : ['npx', ['--yes']];
  sh(runner[0], [...runner[1], 'postject@1.0.0-alpha.6', outFile, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', SEA_FUSE, '--overwrite']);

  const sha = crypto.createHash('sha256').update(fs.readFileSync(outFile)).digest('hex');
  log(`built ${outFile} (${(fs.statSync(outFile).size / 1048576).toFixed(1)} MB) sha256 ${sha}`);
  if (IS_WIN_TARGET && spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0) {
    const zipFile = outFile.replace(/\.exe$/, '.zip');
    fs.rmSync(zipFile, { force: true });
    sh('zip', ['-j', '-9', '-q', zipFile, outFile]);
    log(`zipped ${zipFile} (${(fs.statSync(zipFile).size / 1048576).toFixed(1)} MB)`);
  }
}

main().catch((error) => {
  console.error(`[build] FAILED: ${error.message}`);
  process.exit(1);
});
