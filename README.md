# Standard Ebooks plugin for BookOrbit

An indexer plugin that lets [BookOrbit](https://github.com/bookorbit/bookorbit) book requests find and download ebooks from [Standard Ebooks](https://standardebooks.org), the volunteer project that produces carefully edited, public domain ebooks.

It works two ways, and you choose by filling in (or leaving blank) one field:

| | Without a membership | With a Patrons Circle membership |
|---|---|---|
| Credential field | Leave blank | Your Patrons Circle email address |
| How it searches | The public search page (`/ebooks?query=…`) | The official OPDS catalog feed (`/feeds/opds/all?query=…`) |
| File sizes and language shown | No | Yes |
| Sturdiness | Can break if Standard Ebooks redesigns its pages | Uses the documented feed |

Standard Ebooks only offers its OPDS feeds to [Patrons Circle](https://standardebooks.org/donations/new?join-patrons-circle) members. Every book is free to download either way.

## Install

1. Download **[index.mjs](https://github.com/norbsmaq/bookorbit-standard-ebooks/releases/latest/download/index.mjs)** (always the latest release).
2. In BookOrbit, go to **Settings > Server > Requests** and use **Install plugin** to upload `index.mjs` (superuser only).
3. On the same page, add an indexer and pick **Standard Ebooks** as its type. Leave the base URL as `https://standardebooks.org`.
4. Optional: if you are a Patrons Circle member, put your Patrons Circle email address in the field BookOrbit labels **API key**. Leave it blank otherwise.
5. Optional: under **Formats, in order of preference**, choose which file to fetch. The default is `epub`, then `kepub`, then `azw3`. BookOrbit can convert an epub for a Kobo itself; choose `kepub` first if you'd rather have Standard Ebooks' own Kobo file.
6. Use **Test** to check it answers.

This plugin downloads files itself, so no download client is needed. As with other direct-download plugins, BookOrbit needs a default destination for ebooks (Settings > System > Requests).

## Updates

From version 1.1.0 the plugin publishes signed updates, the same way the Project Gutenberg plugin does. BookOrbit checks for a new version every 12 hours and installs it only if it carries a valid signature from this repository's key.

- Install 1.1.0 or later by hand once (older copies don't know where to look for updates).
- In Settings > Server > Requests, turn on automatic updates for Standard Ebooks if you want new versions installed without asking. Otherwise use **Check for updates** and install them yourself.

### Releasing (maintainers)

Raise `version` in `index.mjs` and push to `main`. The GitHub Actions workflow runs the checks, signs that exact commit into `update.json` with the `SIGNING_KEY` repository secret (an Ed25519 private key, either PEM or an unencrypted OpenSSH key from `ssh-keygen -t ed25519`), and publishes a GitHub release with `index.mjs` attached. The signing key never leaves the secret, and `scripts/release.mjs` never runs the plugin's code.

## How downloads work

Standard Ebooks answers a plain request for a book file with a "thank you" page instead of the file. Read from the site's own source ([standardebooks/web](https://github.com/standardebooks/web), `www/ebooks/download.php`):

- **Without a membership**, that page refreshes to the same file with a `download-token` that is valid for 30 seconds. When a release is grabbed, the plugin follows that refresh the way a browser does, and BookOrbit starts the download right away. If BookOrbit restarts partway through a download, the token will have expired and the grab fails with "answered with a web page rather than a file". Grab it again.
- **With a membership**, the plugin uses the same kind of link the Patrons Circle feed gives your ereader app (`…/downloads/<file>.epub?identifier=<your email>`), which skips the thank you page and does not expire. That link is only sent to Standard Ebooks and is kept in your own BookOrbit database. Search results never include it.

## Being polite to Standard Ebooks

Standard Ebooks is a small, donation-funded project. The plugin makes one request per search, reads a book's page only for the release you actually grab, sends a User-Agent that names itself, and reports rate limiting (HTTP 429) as such instead of retrying. The site limits downloads per IP address (at the time of writing, it blocks an address that makes more than 35 in 30 seconds or more than 100 in 6 hours without being logged in), so avoid bulk-grabbing hundreds of books at once. If you use Standard Ebooks a lot, consider [supporting them](https://standardebooks.org/donate).

## Development

`index.mjs` has no dependencies, following BookOrbit's plugin contract (`packages/plugin-api` in the BookOrbit repo): a single ES module, at most 512 KB, that only reaches the network through `host.fetch`.

Offline checks against saved excerpts of the site's pages and feed:

```sh
node test/run.mjs
```

The public-page mode was checked end to end against the live site on 2026-12-15 (search, book page, thank you page, and a real file download). The membership (OPDS) mode was written from Standard Ebooks' published feed template and tested against a sample feed, not against a live Patrons Circle account.

## License

MIT. See [LICENSE](LICENSE). Not affiliated with Standard Ebooks or BookOrbit.
