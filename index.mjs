/**
 * Standard Ebooks as a BookOrbit indexer plugin.
 *
 * Standard Ebooks (https://standardebooks.org) produces carefully edited, public domain ebooks.
 * Every book is free to download. This plugin can find them in one of two ways:
 *
 * - Without a credential, it reads the public search page and each book's page, the same pages a
 *   browser sees. That works for anyone, but a site redesign can break it.
 * - With a Patrons Circle email address as the credential, it uses the official OPDS catalog feed,
 *   which is the sturdier route and states file sizes and languages.
 *
 * Dependency free and single file on purpose. A plugin runs inside the BookOrbit process with that
 * process's access, so it has to be something a person can read start to finish before trusting it.
 *
 * How downloads work, read from the site's own source (github.com/standardebooks/web,
 * www/ebooks/download.php, checked 2026-12-15):
 *
 * - A plain request for a book file answers with a "thank you" page (HTML, status 200) rather than
 *   the file. That page refreshes to the same file with a `download-token` that is valid for 30
 *   seconds, which is how a browser without cookies gets the file. Without a credential, this
 *   plugin follows that same refresh when a release is grabbed, and BookOrbit starts the download
 *   straight away. If BookOrbit restarts mid-download, the token will have expired and the grab
 *   fails with "answered with a web page"; grab it again.
 * - Patrons Circle members get feed download links carrying `?identifier=<email>`, which skip the
 *   thank you page and do not expire. With a credential, this plugin builds the same link. The
 *   link is only ever sent to Standard Ebooks and is stored in your own BookOrbit database.
 */

const USER_AGENT = 'BookOrbit-StandardEbooks/1.0 (+https://github.com/norbsmaq/bookorbit-standard-ebooks)';

/** One page of search results is all a search asks for. The site's own pages offer 12, 24 or 48. */
const MAX_RESULTS = 24;

/** The formats Standard Ebooks publishes, as BookOrbit names them. */
const FORMAT_OPTIONS = ['epub', 'kepub', 'azw3', 'advanced-epub'];

/** What each option is handed to BookOrbit as. An advanced epub is still an epub. */
const BOOKORBIT_FORMAT = { epub: 'epub', kepub: 'kepub', azw3: 'azw3', 'advanced-epub': 'epub' };

export default {
  apiVersion: 1,
  version: '1.1.0',
  /**
   * Signed updates. BookOrbit checks this manifest every 12 hours and installs a newer version
   * only if its Ed25519 signature verifies against this key. See README "Updates".
   */
  update: {
    manifestUrl: 'https://raw.githubusercontent.com/norbsmaq/bookorbit-standard-ebooks/main/update.json',
    ed25519PublicKey: 'lnZXKv-CoWAqXxmLqAdZ7SI7mm-RspguEUODs4QWIdI',
  },
  type: 'standard-ebooks',
  label: 'Standard Ebooks',
  /**
   * Optional. Blank means the public pages; a Patrons Circle email means the OPDS feed. BookOrbit
   * labels this field "API key"; the site also accepts the account's UUID in place of the email.
   */
  requiresCredential: false,
  credentialKind: 'apiKey',
  mediaKinds: ['ebook'],
  usesCategories: false,
  seedsBack: false,
  defaultBaseUrl: 'https://standardebooks.org',
  baseUrlHint:
    'Leave as https://standardebooks.org. Optional: put your Patrons Circle email address in the API key field to use the official OPDS feed instead of the public web pages.',
  settingsFields: [
    {
      key: 'formats',
      type: 'string',
      format: 'list',
      options: FORMAT_OPTIONS,
      minItems: 1,
      default: 'epub,kepub,azw3',
      label: 'Formats, in order of preference',
      hint: 'The first one a book offers is downloaded. "epub" is the compatible epub; BookOrbit can convert it for a Kobo itself. "kepub" is Standard Ebooks\' own Kobo file.',
    },
  ],

  async search(query, config, host, signal) {
    const text = host.buildSearchText(query);
    const limit = Math.max(1, Math.min(query.limit || MAX_RESULTS, MAX_RESULTS));
    const books = hasCredential(config) ? await searchFeed(text, limit, config, host) : await searchPages(text, limit, config, host);
    if (signal?.aborted) return [];

    const preference = formatPreference(config);
    const releases = [];
    for (const book of books) {
      // The feed states which files a book has. The search page does not, so a page result names
      // the preferred format and the book page is read only for the release an approver picks.
      const file = book.files ? pickFile(book.files, preference) : null;
      if (book.files && !file) continue;
      const formatKey = file ? file.formatKey : preference[0];

      releases.push({
        guid: book.path,
        title: book.authors.length ? `${book.title} - ${book.authors.join(', ')}` : book.title,
        bookTitle: book.title,
        ...(book.authors.length ? { author: book.authors.join(', ') } : {}),
        sizeBytes: file?.sizeBytes ?? null,
        // No swarm exists. Null, never zero, or the zero-seeder hard filter drops everything.
        seeders: null,
        leechers: null,
        format: BOOKORBIT_FORMAT[formatKey],
        // A clean link with no credential in it. The credential is added only when grabbed.
        ...(file ? { downloadUrl: file.url } : {}),
        infoUrl: siteUrl(config, book.path),
        ...(book.language ? { language: book.language } : {}),
        freeleech: true,
        primaryFileCount: 1,
      });
    }
    return releases;
  },

  async test(config, host) {
    try {
      if (hasCredential(config)) {
        const feed = await call(config, host, '/feeds/opds/all', { query: 'dickens', 'per-page': '1' }, 'application/atom+xml');
        if (!/<feed\b/.test(feed)) return { success: false, error: 'The OPDS feed did not answer with a catalog' };
        return { success: true, indexerName: 'Standard Ebooks (Patrons Circle OPDS feed)' };
      }
      const page = await call(config, host, '/ebooks', { query: 'dickens', 'per-page': '12' }, 'text/html');
      if (!/typeof="schema:Book"/.test(page)) {
        return { success: false, error: 'The search page answered, but in a shape this plugin does not recognise. The site may have changed.' };
      }
      return { success: true, indexerName: 'Standard Ebooks (public pages)' };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },

  async resolveFile(release, config, host) {
    const preference = formatPreference(config);
    let file = null;

    if (release.downloadUrl) {
      file = { url: release.downloadUrl, formatKey: formatKeyOf(new URL(release.downloadUrl).pathname), sizeBytes: release.sizeBytes ?? null };
    } else {
      // A book's page lists every file it has.
      const page = await call(config, host, release.guid, {}, 'text/html');
      file = pickFile(downloadLinksIn(page, config), preference);
    }
    if (!file || !file.formatKey) throw host.fail('error', `lists "${release.title}" but offers none of the chosen formats. Pick another release.`);

    const fileName = decodeURIComponent(new URL(file.url).pathname.split('/').pop() || 'book.epub');
    const format = BOOKORBIT_FORMAT[file.formatKey];

    if (hasCredential(config)) {
      const url = new URL(file.url);
      url.search = new URLSearchParams({ identifier: config.credential.trim() }).toString();
      return { url: url.href, fileName, sizeBytes: file.sizeBytes, format };
    }

    return { url: await tokenUrl(file.url, config, host), fileName, sizeBytes: file.sizeBytes, format };
  },
};

/* ---------------------------------------------------------------------------------------------- */
/* Finding books                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

/** The Patrons Circle OPDS search, which states files, sizes and languages for every result. */
async function searchFeed(text, limit, config, host) {
  const feed = await call(config, host, '/feeds/opds/all', { query: text, 'per-page': String(limit) }, 'application/atom+xml');
  const books = [];
  for (const entry of entriesOf(feed)) {
    const id = tagText(entry, 'id');
    const title = tagText(entry, 'title');
    if (!id || !title) continue;
    const path = bookPath(id);
    if (!path) continue;

    const authors = [...entry.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/g)].map((m) => tagText(m[1], 'name')).filter(Boolean);
    const language = (tagText(entry, 'dc:language') ?? '').split('-')[0].toLowerCase() || undefined;
    const files = linksOf(entry)
      .filter((link) => link.rel === 'http://opds-spec.org/acquisition/open-access' && link.href)
      .map((link) => fileFromHref(link.href, config, toNumber(link.length)))
      .filter(Boolean);

    books.push({ path, title, authors, language, files });
    if (books.length >= limit) break;
  }
  return books;
}

/** The public search page. One request; no book page is read until a release is grabbed. */
async function searchPages(text, limit, config, host) {
  const page = await call(config, host, '/ebooks', { query: text, 'per-page': '24' }, 'text/html');
  const books = [];
  for (const match of page.matchAll(/<li\b([^>]*\btypeof="schema:Book"[^>]*)>([\s\S]*?)<\/li>/g)) {
    const about = /\babout="([^"]+)"/.exec(match[1])?.[1];
    const path = about ? bookPath(decodeXml(about)) : null;
    if (!path) continue;

    const body = match[2];
    // The title is the first schema:name; author names sit inside the author paragraphs.
    const authorBlocks = [...body.matchAll(/<p\b[^>]*class="author"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    const withoutAuthors = body.replace(/<p\b[^>]*class="author"[^>]*>[\s\S]*?<\/p>/g, '');
    const title = stripTags(/property="schema:name"[^>]*>([\s\S]*?)<\/span>/.exec(withoutAuthors)?.[1] ?? '');
    if (!title) continue;
    const authors = authorBlocks
      .flatMap((block) => [...block.matchAll(/property="schema:name"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => stripTags(m[1])))
      .filter(Boolean);

    books.push({ path, title, authors, language: undefined, files: null });
    if (books.length >= limit) break;
  }
  return books;
}

/* ---------------------------------------------------------------------------------------------- */
/* Files                                                                                           */
/* ---------------------------------------------------------------------------------------------- */

/** Every book file a book page links to, as `{ url, formatKey, sizeBytes }`. */
function downloadLinksIn(html, config) {
  const files = [];
  for (const match of html.matchAll(/\bhref="([^"]*\/downloads\/[^"]+)"/g)) {
    const file = fileFromHref(decodeXml(match[1]), config, null);
    if (file && !files.some((f) => f.url === file.url)) files.push(file);
  }
  return files;
}

/** A book file on the configured site, or null for anything else (covers, thumbnails, other hosts). */
function fileFromHref(href, config, sizeBytes) {
  let url;
  try {
    url = new URL(href, config.baseUrl);
  } catch {
    return null;
  }
  if (url.host !== new URL(config.baseUrl).host) return null;
  const formatKey = formatKeyOf(url.pathname);
  if (!formatKey || !/^\/ebooks\/.+\/downloads\/[^/]+$/.test(url.pathname)) return null;
  url.search = '';
  url.hash = '';
  return { url: url.href, formatKey, sizeBytes };
}

/** Standard Ebooks names its files consistently: `_advanced.epub`, `.kepub.epub`, `.azw3`, `.epub`. */
function formatKeyOf(pathname) {
  const name = pathname.toLowerCase();
  if (name.endsWith('_advanced.epub')) return 'advanced-epub';
  if (name.endsWith('.kepub.epub')) return 'kepub';
  if (name.endsWith('.azw3')) return 'azw3';
  if (name.endsWith('.epub')) return 'epub';
  return null;
}

function pickFile(files, preference) {
  for (const key of preference) {
    const file = files.find((f) => f.formatKey === key);
    if (file) return file;
  }
  return null;
}

function formatPreference(config) {
  const raw = typeof config.settings?.formats === 'string' ? config.settings.formats : 'epub,kepub,azw3';
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => FORMAT_OPTIONS.includes(s));
  return list.length ? list : ['epub'];
}

/**
 * Without a membership, a book file is served after a "thank you" page that refreshes to the same
 * file with a short-lived token. This reads that refresh, as a browser would. Where the site serves
 * the file straight away instead, the plain link is used.
 */
async function tokenUrl(fileUrl, config, host) {
  const response = await send(host, fileUrl, 'text/html,*/*');
  const type = response.headers.get('content-type') ?? '';
  // The thank you page is served as `application/xhtml+xml` to most clients and as `text/html`
  // only to Safari, so anything that is not plainly a page is taken to be the file itself.
  if (!/^(?:text\/html|application\/xhtml\+xml|text\/xml|application\/xml)\b/i.test(type)) {
    await response.body?.cancel?.().catch(() => {});
    return fileUrl;
  }
  const html = await response.text();
  const refresh = /<meta\b[^>]*http-equiv="refresh"[^>]*content="[^"]*?url=([^"]+)"/i.exec(html)?.[1];
  if (!refresh) throw host.fail('error', 'answered the download with a web page that has no download link. The site may have changed.');

  const next = new URL(decodeXml(refresh.trim()), fileUrl);
  if (next.host !== new URL(fileUrl).host || next.pathname !== new URL(fileUrl).pathname) {
    throw host.fail('error', 'pointed the download somewhere unexpected, so it was not followed.');
  }
  return next.href;
}

/* ---------------------------------------------------------------------------------------------- */
/* HTTP                                                                                            */
/* ---------------------------------------------------------------------------------------------- */

function hasCredential(config) {
  return typeof config.credential === 'string' && config.credential.trim() !== '';
}

function siteUrl(config, path) {
  return new URL(path, config.baseUrl).href;
}

async function call(config, host, path, params, accept) {
  const url = new URL(path, config.baseUrl);
  const search = new URLSearchParams(params).toString();
  if (search) url.search = search;
  const response = await send(host, url.href, accept, path.startsWith('/feeds/') ? config : null);
  return response.text();
}

/** Sends the credential only on feed requests, and only to the configured site. */
async function send(host, url, accept, credentialConfig = null) {
  const headers = { Accept: accept, 'User-Agent': USER_AGENT };
  if (credentialConfig && hasCredential(credentialConfig)) {
    headers.Authorization = `Basic ${base64(`${credentialConfig.credential.trim()}:`)}`;
  }

  let response;
  try {
    response = await host.fetch(url, { headers });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') throw host.fail('timeout', 'did not answer in time');
    // host.fetch throws its own failures (address checks, limits) already shaped by host.fail.
    if (error instanceof Error && 'failure' in error) throw error;
    throw host.fail('unreachable', `could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (response.status === 401 || response.status === 403) {
    throw host.fail('unauthorized', credentialConfig ? 'did not accept that email as a Patrons Circle member' : `refused the request (${response.status})`);
  }
  if (response.status === 429) throw host.fail('throttled', 'is rate limiting this server; try again later');
  if (response.status === 404) throw host.fail('error', 'has no such page (404)');
  if (!response.ok) throw host.fail('error', `answered ${response.status}`);
  return response;
}

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/* ---------------------------------------------------------------------------------------------- */
/* Parsing                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

/** `/ebooks/author/title[/translator...]` from a book URL or path, or null for anything else. */
function bookPath(value) {
  let path;
  try {
    path = new URL(value, 'https://standardebooks.org').pathname;
  } catch {
    return null;
  }
  path = path.replace(/\/+$/, '');
  return /^\/ebooks\/[a-z0-9-]+(?:\/[a-z0-9_-]+)+$/i.test(path) && !path.includes('/downloads') ? path : null;
}

/**
 * Just enough Atom to read this feed, because a plugin carries no dependencies and cannot import an
 * XML parser. Standard Ebooks' feed is machine-generated and regular. Not a general XML parser.
 */
function entriesOf(xml) {
  return [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)].map((match) => match[1]);
}

function tagText(entry, name) {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(entry);
  return match ? decodeXml(match[1]).trim() : undefined;
}

function linksOf(entry) {
  return [...entry.matchAll(/<link\b([^>]*?)\/?>/g)].map((match) => {
    const attributes = {};
    for (const attribute of match[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) attributes[attribute[1]] = decodeXml(attribute[2]);
    return attributes;
  });
}

function stripTags(html) {
  return decodeXml(html.replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** `&amp;` last, or an escaped entity in the source decodes twice. */
function decodeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
