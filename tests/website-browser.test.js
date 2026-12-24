import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { startTestServer, client } from './helpers/server.js';
import { localPolicy } from './helpers/mockWebsite.js';
import { startBrowserSite } from './helpers/mockBrowserSite.js';

/**
 * Phase 8, browser-based discovery: pages whose links are written by JavaScript, download
 * buttons without a link, files on another (public) server, redirects; and the browser never
 * becomes a way to reach this computer, private networks or the cloud metadata address.
 * These tests need Google Chrome, Microsoft Edge or Chromium; without one they are skipped
 * (and say so).
 */
process.env.WEBSITE_DELAY_MS = '0';
// The test server is started before any server module is loaded, so that it uses its own
// temporary folder (never the one of a server running on this computer).
const srv = await startTestServer();
const { cookieHeader, createRenderer, findBrowser } = await import('../server/website/browser.js');
const { discover } = await import('../server/website/discover.js');
const { createAgents, createPacer } = await import('../server/website/net.js');
const { createRobots } = await import('../server/website/robots.js');
const browserPath = findBrowser();
const skip = browserPath ? false : 'no Chrome, Edge or Chromium is installed on this computer';

let web;
let policy;
before(async () => {
  web = await startBrowserSite();
  policy = localPolicy(web.ports, web.names);
});
after(async () => {
  await web?.close();
  await srv.close();
});

async function search(url, { scope, browser = true } = {}) {
  const agents = createAgents();
  const robots = createRobots({ policy, agents });
  const pacer = createPacer();
  const renderer = browser ? await createRenderer({ policy, agents, robots, pacer, executablePath: browserPath }) : null;
  if (browser) assert.ok(renderer, 'the browser starts');
  try {
    return await discover(url, { policy, agents, robots, pacer, renderer, limits: { pages: 20 }, scope });
  } finally {
    await renderer?.close();
    agents.destroy();
  }
}
const hitsOf = (p) => [...web.hits.site.entries()].filter(([k]) => k.split(' ')[1] === p).reduce((n, [, v]) => n + v, 0);
const resetHits = () => {
  web.hits.site.clear();
  web.hits.cdn.clear();
  web.hits.internal.length = 0;
};

describe('browser-based discovery', { skip }, () => {
  it('the HTML as sent has no PDF link: without a browser nothing is found (the cause of the CICT failure)', async () => {
    const r = await search(`${web.base}/js/book`, { browser: false });
    assert.equal(r.candidates.length, 0);
    assert.equal(r.state.browser, null);
  });

  it('one page: links written by JavaScript, a download button, a file server, a redirect; only that page is searched', async () => {
    resetHits();
    const r = await search(`${web.base}/js/book`);
    assert.equal(r.state.scope, 'page');
    assert.equal(r.state.browser !== null, true);
    assert.equal(r.state.pagesRendered, 1);
    assert.deepEqual(r.pages.map((p) => p.url), [`${web.base}/js/book`], 'only this page was read');
    const by = Object.fromEntries(r.candidates.map((c) => [c.url.replace(web.base, '').replace(web.cdnBase, 'CDN'), c]));
    assert.deepEqual(Object.keys(by).sort(), [
      '/files/gone.pdf', '/files/one.pdf', '/files/web-page.pdf', '/get?id=7', '/redir/three',
      `CDN/books/${encodeURIComponent(web.tamilCdnName)}`,
    ].sort());
    // A link written by the script, a file on the public file server, a redirect, a button.
    assert.equal(by['/files/one.pdf'].status, 'ready');
    assert.equal(by[`CDN/books/${encodeURIComponent(web.tamilCdnName)}`].status, 'ready');
    assert.equal(by[`CDN/books/${encodeURIComponent(web.tamilCdnName)}`].external, true);
    assert.equal(by['/redir/three'].status, 'ready');
    assert.equal(by['/redir/three'].finalUrl, `${web.base}/files/three.pdf`);
    assert.equal(by['/get?id=7'].status, 'ready');
    assert.equal(by['/get?id=7'].linkText, 'Download all volumes', 'found by clicking the button');
    assert.equal(by['/get?id=7'].fileName, web.tamilButtonName);
    assert.equal(by['/files/gone.pdf'].status, 'unreachable');
    // Nothing else of the website was read: not the home page, other books, menus.
    for (const p of ['/', '/js/other', '/about']) assert.equal(hitsOf(p), 0, `${p} was not visited`);
    assert.equal(hitsOf('/files/other.pdf'), 0);
    // View counters (POST) are never sent.
    assert.equal(hitsOf('/api/count'), 0, 'no POST request');
    assert.equal(r.state.requestsNotSent >= 1, true);
  });

  it('the browser never reaches this computer, private networks or the metadata address', async () => {
    resetHits();
    const r = await search(`${web.base}/js/book`);
    assert.deepEqual(web.hits.internal, [], 'the internal service received nothing: no iframe, image, fetch or WebSocket');
    const blocked = r.blockedRequests.map((b) => b.url);
    for (const address of [`http://127.0.0.1:${web.internalPort}/frame`, `http://127.0.0.1:${web.internalPort}/api/secret`, 'http://169.254.169.254/latest/meta-data/', 'http://10.20.30.40/private']) {
      assert.ok(blocked.includes(address), `${address} is reported as not sent (${blocked.join(', ')})`);
    }
    assert.equal(r.state.requestsBlocked, r.blockedRequests.length);
  });

  it('the address of the home page searches the whole website, with the browser', async () => {
    resetHits();
    const r = await search(`${web.base}/`);
    assert.equal(r.state.scope, 'site');
    const read = r.pages.map((p) => p.url.replace(web.base, '')).sort();
    assert.deepEqual(read, ['/', '/about', '/js/book', '/js/other']);
    assert.equal(r.state.pagesRendered, 4);
    const found = r.candidates.map((c) => c.url.replace(web.base, ''));
    for (const p of ['/files/other.pdf', '/files/one.pdf', '/get?id=7', '/redir/three']) assert.ok(found.includes(p), `${p} found (${found.join(', ')})`);
    assert.deepEqual(web.hits.internal, []);
  });

  it('cookies of the browser session go only to their own website', () => {
    const cookies = [
      { name: 'a', value: '1', domain: 'library.example', path: '/', secure: false, expires: -1 },
      { name: 'b', value: '2', domain: '.library.example', path: '/books', secure: true, expires: -1 },
      { name: 'old', value: '3', domain: 'library.example', path: '/', secure: false, expires: 1 },
    ];
    assert.equal(cookieHeader(cookies, 'https://library.example/books/x.pdf'), 'a=1; b=2');
    assert.equal(cookieHeader(cookies, 'http://library.example/books/x.pdf'), 'a=1', 'a secure cookie is not sent without https');
    assert.equal(cookieHeader(cookies, 'https://cdn.example/x.pdf'), '', 'nothing for another website');
    assert.equal(cookieHeader(cookies, 'https://evil-library.example/x.pdf'), '');
  });
});

describe('browser-based discovery through the web API: download, ZIP and report', { skip }, () => {
  let api;
  let setPolicy;
  before(async () => {
    api = client(srv.base);
    ({ setWebsitePolicy: setPolicy } = await import('../server/website/sessions.js'));
    setPolicy(policy);
  });
  after(async () => {
    setPolicy?.(null);
  });
  const wait = async (id, timeout = 120_000) => {
    const started = Date.now();
    for (;;) {
      const { status, body } = await api.json('GET', `/api/website/sessions/${id}`);
      assert.equal(status, 200);
      if (!['discovering', 'downloading', 'zipping'].includes(body.status)) return body;
      if (Date.now() - started > timeout) throw new Error(`timeout: ${body.status}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it('the PDFs a visitor can download are in the ZIP byte for byte, with Tamil names; failures are reported as failures', async () => {
    resetHits();
    const res = await api.json('POST', '/api/website/sessions', { url: `${web.base}/js/book` });
    assert.equal(res.status, 202);
    const s = await wait(res.body.id);
    assert.equal(s.status, 'ready', JSON.stringify(s.error));
    assert.equal(s.discovery.scope, 'page');
    assert.ok(s.discovery.browser, 'the browser was used');
    assert.equal(s.discovery.pagesRendered, 1);
    assert.ok(s.discovery.requestsBlocked >= 4);
    assert.deepEqual([s.counts.pdfLinks, s.counts.valid, s.counts.unavailable], [6, 5, 1]);

    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    assert.equal(done.status, 'done');
    assert.deepEqual([done.counts.downloaded, done.counts.failed], [4, 1], 'the web page that claimed to be a PDF is a failure, not a download');
    const failed = done.items.find((i) => i.url.endsWith('/files/web-page.pdf'));
    assert.equal(failed.download.status, 'failed');
    assert.match(failed.download.error, /web page/);
    assert.equal(done.items.find((i) => i.url.endsWith('/files/gone.pdf')).download, null, 'a missing file is never offered');

    const zip = await fetch(srv.base + done.zip.downloadUrl);
    assert.equal(zip.status, 200);
    const files = await unzip(Buffer.from(await zip.arrayBuffer()));
    const names = [...files.keys()];
    const named = (end) => files.get(names.find((n) => n.endsWith(end)));
    assert.ok(named('/one.pdf').equals(web.pdf.one));
    assert.ok(named('/three.pdf').equals(web.pdf.three), 'through the redirect');
    assert.ok(named(`/${web.tamilCdnName}`).equals(web.pdf.two), 'from the file server, with its Tamil name');
    assert.ok(named(`/${web.tamilButtonName}`).equals(web.pdf.seven), 'from the button, with its Tamil name');
    assert.equal(names.filter((n) => n.endsWith('.pdf')).length, 4);
    const manifest = named('manifest.csv').toString('utf8');
    assert.match(manifest, /Not included: download failed,.*web-page\.pdf.*web page/);
    assert.match(manifest, /Not downloadable: The link answered with status 404,.*gone\.pdf/);
    assert.match(manifest, new RegExp(`/get\\?id=7.*${web.cdnBase.replace(/[.:]/g, '\\$&')}/stream/7`), 'the address clicked and the address the file came from');
    assert.deepEqual(web.hits.internal, []);
  });
});

async function unzip(bytes) {
  const file = path.join(os.tmpdir(), `cict-browser-zip-${process.pid}-${Date.now()}.zip`);
  await fs.writeFile(file, bytes);
  try {
    return await new Promise((resolve, reject) => {
      const out = new Map();
      yauzl.open(file, { lazyEntries: true, strictFileNames: true }, (err, zip) => {
        if (err) return reject(err);
        zip.on('entry', (e) => zip.openReadStream(e, (x, s) => {
          if (x) return reject(x);
          const parts = [];
          s.on('data', (c) => parts.push(c));
          s.on('end', () => {
            out.set(e.fileName, Buffer.concat(parts));
            zip.readEntry();
          });
        }));
        zip.on('end', () => resolve(out));
        zip.readEntry();
      });
    });
  } finally {
    await fs.rm(file, { force: true });
  }
}
