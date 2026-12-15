// Signs a release for BookOrbit's update channel. Never imports the plugin: it runs with the
// private key in reach, and executing plugin code there would hand that code the key.
//
//   node scripts/release.mjs pending   print the version in index.mjs if update.json is behind it, else nothing
//   node scripts/release.mjs sign      sign index.mjs as committed at COMMIT and write update.json
//
// `sign` reads the PEM private key from the SIGNING_KEY environment variable and the commit from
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

  const privateKey = createPrivateKey(process.env.SIGNING_KEY);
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
