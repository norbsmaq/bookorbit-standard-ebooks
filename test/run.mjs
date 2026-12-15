// Offline checks for index.mjs against saved page and feed excerpts. No network.
// Run with: node test/run.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const fixture = (name) => readFileSync(here(`fixtures/${name}`), 'utf8');
const plugin = (await import(here('../index.mjs'))).default;

const EMAIL = 'reader@example.com';
const requests = [];

const host = {
  async fetch(url, init) {
    const auth = init?.headers?.Authorization ?? null;
    requests.push({ url, auth });
    const u = new URL(url);
    const html = (body) => new Response(body, { headers: { 'content-type': 'text/html; charset=UTF-8' } });

    if (u.pathname === '/feeds/opds/all') {
      if (auth !== `Basic ${Buffer.from(`${EMAIL}:`).toString('base64')}`) return new Response('no', { status: 401 });
      return new Response(fixture('opds.xml'), { headers: { 'content-type': 'application/atom+xml' } });
    }
    if (u.pathname === '/ebooks') return html(u.searchParams.get('query').includes('zzz') ? '<main></main>' : fixture('search.html'));
    if (u.pathname === '/ebooks/mary-shelley/frankenstein') return html(fixture('book.html'));
    if (u.pathname.includes('/downloads/')) {
      // Standard Ebooks serves its pages as XHTML to every client except Safari.
      return new Response(fixture('thanks.html').replace('/ebooks/mary-shelley/frankenstein/downloads/mary-shelley_frankenstein.kepub.epub', u.pathname), {
        headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' },
      });
    }
    return new Response('not found', { status: 404 });
  },
  buildSearchText: (q) => [q.title, q.author].filter(Boolean).join(' '),
  fail: (failure, message) => Object.assign(new Error(`Standard Ebooks: ${message}`), { failure }),
  logger: console,
  saveCredential: async () => {},
};

const config = (credential, formats) => ({
  id: 1,
  name: 'Standard Ebooks',
  baseUrl: 'https://standardebooks.org',
  credential,
  allowPrivateAddress: false,
  categories: { ebook: [], audiobook: [] },
  settings: formats ? { formats } : null,
});
const signal = new AbortController().signal;
const query = (title, author) => ({ title, author, isbn13: null, isbn13s: [], mediaKind: 'ebook', language: null, limit: 50 });

// Public pages, no credential.
{
  const releases = await plugin.search(query('Frankenstein', 'Mary Shelley'), config(null), host, signal);
  assert.equal(releases.length, 2);
  assert.equal(releases[0].guid, '/ebooks/mary-shelley/frankenstein');
  assert.equal(releases[0].bookTitle, 'Frankenstein');
  assert.equal(releases[0].author, 'Mary Shelley');
  assert.equal(releases[1].guid, '/ebooks/leo-tolstoy/war-and-peace/louise-maude_aylmer-maude');
  assert.equal(releases[0].seeders, null);
  assert.ok(requests.every((r) => r.auth === null), 'no credential is sent without one');

  const epub = await plugin.resolveFile(releases[0], config(null), host, signal);
  assert.match(epub.url, /\/mary-shelley_frankenstein\.epub\?download-token=/);
  assert.equal(epub.format, 'epub');

  const kepub = await plugin.resolveFile(releases[0], config(null, 'kepub,epub'), host, signal);
  assert.match(kepub.url, /\.kepub\.epub\?download-token=/);
  assert.equal(kepub.format, 'kepub');

  const advanced = await plugin.resolveFile(releases[0], config(null, 'advanced-epub'), host, signal);
  assert.match(advanced.url, /_advanced\.epub\?download-token=/);

  const none = await plugin.search(query('zzz', null), config(null), host, signal);
  assert.equal(none.length, 0);

  assert.equal((await plugin.test(config(null), host)).success, true);
}

// Patrons Circle OPDS feed, with a credential.
{
  requests.length = 0;
  const releases = await plugin.search(query('War and Peace', 'Leo Tolstoy'), config(` ${EMAIL} `), host, signal);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].language, 'en');
  assert.equal(releases[0].sizeBytes, 3000000);
  assert.ok(!releases[0].downloadUrl.includes('identifier'), 'search results never carry the email');

  const file = await plugin.resolveFile(releases[0], config(EMAIL), host, signal);
  assert.match(file.url, /\.epub\?identifier=reader%40example\.com$/);

  const kepub = (await plugin.search(query('War and Peace', 'Leo Tolstoy'), config(EMAIL, 'kepub'), host, signal))[0];
  assert.equal(kepub.format, 'kepub');

  const azw3Only = await plugin.search(query('War and Peace', 'Leo Tolstoy'), config(EMAIL, 'azw3'), host, signal);
  assert.equal(azw3Only.length, 0, 'a book without a chosen format is left out');

  assert.equal((await plugin.test(config(EMAIL), host)).success, true);
  const wrong = await plugin.test(config('someone@example.com'), host);
  assert.equal(wrong.success, false);
}

console.log('All checks passed.');
