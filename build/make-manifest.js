'use strict';
/**
 * Creates and signs the update manifest that installed agents check every 6 hours.
 *
 *   node build/make-manifest.js --version=2.2.0 --out=dist \
 *     --file=windows-x64=dist/SoftwariPrintAgentSetup.exe=https://github.com/<owner>/<repo>/releases/download/v2.2.0/SoftwariPrintAgentSetup.exe
 *
 * The private key comes from the UPDATE_SIGNING_KEY environment variable (PEM) or --key=<pem file>.
 * Writes <out>/update.json and <out>/update.json.sig (Ed25519 signature of the exact bytes, base64).
 * Agents refuse any manifest whose signature does not match the public key built into them.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
const arg = (k) => {
  const hit = args.find((a) => a.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : '';
};

function fail(msg) {
  console.error(`[manifest] ${msg}`);
  process.exit(1);
}

const version = arg('version') || (args.includes('--check-key') ? '' : fail('--version is required'));
const out = path.resolve(arg('out') || 'dist');
const keyPem = process.env.UPDATE_SIGNING_KEY || (arg('key') ? fs.readFileSync(arg('key'), 'utf8') : '');
if (!keyPem.includes('PRIVATE KEY')) {
  fail('no signing key: set the UPDATE_SIGNING_KEY secret (PEM) or pass --key=<file>');
}
let privateKey;
try {
  privateKey = crypto.createPrivateKey(keyPem);
} catch (error) {
  fail(`the signing key could not be read (copy all 3 lines of update-signing-key.pem): ${error.message}`);
}
if (privateKey.asymmetricKeyType !== 'ed25519') fail('the signing key must be an Ed25519 key');
// Never publish a manifest the installed agents would reject: the key must match the one built in.
const builtIn = (fs.readFileSync(path.join(__dirname, '..', 'src', 'updater.js'), 'utf8').match(/RELEASE_PUBLIC_KEY = '([^']+)'/) || [])[1];
const derived = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
if (builtIn && builtIn !== derived) {
  fail(`this signing key does NOT match the public key built into the agents (src/updater.js).\n  built in: ${builtIn}\n  this key: ${derived}`);
}
console.log('[manifest] signing key matches the public key built into the agents');
// --check-key: only verify the key (used by the "Check signing key" workflow run), sign nothing.
if (args.includes('--check-key')) process.exit(0);

const platforms = {};
for (const spec of args.filter((a) => a.startsWith('--file='))) {
  const [platform, file, ...urlParts] = spec.slice(7).split('=');
  const url = urlParts.join('=');
  if (!platform || !file || !url) fail(`bad --file value: ${spec}`);
  const data = fs.readFileSync(file);
  platforms[platform] = { url, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
}
if (!Object.keys(platforms).length) fail('at least one --file=<platform>=<path>=<url> is required');

const manifest = {
  product: 'softwari-print-agent',
  version,
  publishedAt: new Date().toISOString(),
  notes: arg('notes') || '',
  platforms,
};
const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
const signature = crypto.sign(null, bytes, privateKey);
const publicKey = crypto.createPublicKey(privateKey);
if (!crypto.verify(null, bytes, publicKey, signature)) fail('self-check of the signature failed');

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'update.json'), bytes);
fs.writeFileSync(path.join(out, 'update.json.sig'), `${signature.toString('base64')}\n`);
console.log(`[manifest] ${version}: ${Object.keys(platforms).join(', ')} signed`);
console.log(`[manifest] public key (must match src/updater.js): ${publicKey.export({ format: 'der', type: 'spki' }).toString('base64')}`);
