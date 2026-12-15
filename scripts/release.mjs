// Signs a release for BookOrbit's update channel. Never imports the plugin: it runs with the
// private key in reach, and executing plugin code there would hand that code the key.
//
//   node scripts/release.mjs pending   print the version in index.mjs if update.json is behind it, else nothing
//   node scripts/release.mjs sign      sign index.mjs as committed at COMMIT and write update.json
//
// `sign` reads the private key (PEM, or OpenSSH from ssh-keygen) from the SIGNING_KEY environment variable and the commit from
// COMMIT (GitHub Actions passes GITHUB_SHA). The manifest pins the raw file at that commit, so the
// bytes BookOrbit downloads are exactly the bytes that were signed.

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'norbsmaq/bookorbit-standard-ebooks';
const TYPE = 'standard-ebooks';
const MANIFEST = join(root, 'update.json');
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
const versionIn = (text) => /^\s*version:\s*'([^']+)'/m.exec(text)?.[1] ?? null;
const publicKeyIn = (text) => /\bed25519PublicKey:\s*'([A-Za-z0-9_-]{43})'/.exec(text)?.[1] ?? null;
const published = () => (existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')).version : null);

function newer(a, b) {
  if (!b) return true;
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * A PEM (PKCS#8) Ed25519 key, or an unencrypted OpenSSH one as `ssh-keygen -t ed25519 -N ""` writes
 * it, which Node cannot read itself. For OpenSSH the 32-byte seed is taken from the private section
 * and wrapped as PKCS#8.
 */
function loadKey(text) {
  const trimmed = text.trim();
  if (!trimmed.includes('BEGIN OPENSSH PRIVATE KEY')) return createPrivateKey(trimmed);

  const body = Buffer.from(trimmed.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  let at = 0;
  const magic = 'openssh-key-v1\0';
  if (body.subarray(0, magic.length).toString('latin1') !== magic) throw new Error('not an OpenSSH private key');
  at = magic.length;
  const chunk = () => {
    const length = body.readUInt32BE(at);
    const value = body.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return value;
  };
  if (chunk().toString() !== 'none' || chunk().toString() !== 'none') throw new Error('the OpenSSH key must not have a passphrase');
  chunk(); // KDF options
  if (body.readUInt32BE(at) !== 1) throw new Error('expected exactly one key');
  at += 4;
  chunk(); // public key blob
  const secret = chunk();
  at = 0;
  const read = () => {
    const length = secret.readUInt32BE(at);
    const value = secret.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return value;
  };
  if (secret.readUInt32BE(0) !== secret.readUInt32BE(4)) throw new Error('the OpenSSH key failed its check bytes');
  at = 8;
  if (read().toString() !== 'ssh-ed25519') throw new Error('the OpenSSH key is not Ed25519');
  read(); // public key
  const seed = read().subarray(0, 32);
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

const command = process.argv[2];

if (command === 'pending') {
  const version = versionIn(readFileSync(join(root, 'index.mjs'), 'utf8'));
  if (version && VERSION.test(version) && newer(version, published())) console.log(version);
} else if (command === 'sign') {
  const commit = process.env.COMMIT ?? '';
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('COMMIT must be a full commit id');
  if (!process.env.SIGNING_KEY) throw new Error('SIGNING_KEY is not set');

  const bytes = git('show', `${commit}:index.mjs`);
  const text = bytes.toString('utf8');
  const version = versionIn(text);
  if (!version || !VERSION.test(version)) throw new Error('index.mjs has no plain x.y.z version');
  if (!newer(version, published())) throw new Error(`update.json is already at ${published()}`);

  const privateKey = loadKey(process.env.SIGNING_KEY);
  const signer = createPublicKey(privateKey).export({ format: 'jwk' }).x;
  if (publicKeyIn(text) !== signer) throw new Error('the signing key does not match the public key in index.mjs');

  const signature = sign(null, bytes, privateKey);
  if (!verify(null, bytes, createPublicKey(privateKey), signature)) throw new Error('the new signature does not verify');

  const manifest = {
    schemaVersion: 1,
    type: TYPE,
    version,
    sourceUrl: `https://raw.githubusercontent.com/${REPO}/${commit}/index.mjs`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    signature: signature.toString('base64'),
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Signed ${TYPE} ${version} at ${commit.slice(0, 12)}`);
} else {
  console.error('usage: node scripts/release.mjs pending|sign');
  process.exit(2);
}
