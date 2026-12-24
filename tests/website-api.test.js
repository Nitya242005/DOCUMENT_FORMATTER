import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { startTestServer, client } from './helpers/server.js';
import { localPolicy, startMockWebsite } from './helpers/mockWebsite.js';

/** Phase 8 through the web API, with a digital library running on this computer. */
process.env.WEBSITE_DELAY_MS = '0';
let srv;
let api;
let site;
let big;
let setPolicy;
before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  site = await startMockWebsite();
  big = await startMockWebsite({ largeBytes: 40_000_000 });
  ({ setWebsitePolicy: setPolicy } = await import('../server/website/sessions.js'));
});
after(async () => {
  setPolicy(null);
  await srv.close();
  await site.close();
  await big.close();
});

const wait = async (id, done = (s) => !['discovering', 'downloading', 'zipping'].includes(s.status), timeout = 60_000) => {
  const started = Date.now();
  for (;;) {
    const { status, body } = await api.json('GET', `/api/website/sessions/${id}`);
    assert.equal(status, 200);
    if (done(body)) return body;
    if (Date.now() - started > timeout) throw new Error(`timeout: ${body.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const search = async (url) => {
  const res = await api.json('POST', '/api/website/sessions', { url });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return wait(res.body.id);
};
const byPath = (s, base, p) => s.items.find((i) => i.url === base + p);
async function unzip(bytes) {
  const file = path.join(os.tmpdir(), `cict-zip-${process.pid}-${Date.now()}.zip`);
  await fs.writeFile(file, bytes);
  try {
    return await new Promise((resolve, reject) => {
      const out = new Map();
      yauzl.open(file, { lazyEntries: true, strictFileNames: true }, (err, zip) => {
        if (err) return reject(err);
        zip.on('entry', (e) => zip.openReadStream(e, (x, s) => {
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
const getZip = async (s) => {
  const res = await fetch(srv.base + s.zip.downloadUrl);
  return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), bytes: Buffer.from(await res.arrayBuffer()) };
};

describe('addresses that are refused', () => {
  it('this computer, private networks and invalid addresses: with the real network policy', async () => {
    for (const url of [site.base, 'http://localhost/', 'http://192.168.1.20/books', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://2130706433/', 'ftp://example.org/', 'not a url', 'https://example.org:22/']) {
      const res = await api.json('POST', '/api/website/sessions', { url });
      assert.equal(res.status, 400, url);
      assert.ok(res.body.error.message.length > 5);
      const check = await api.json('POST', '/api/website/check', { url });
      assert.equal(check.status, 422, url);
    }
  });
});

describe('searching and downloading', () => {
  before(() => setPolicy(localPolicy([site.port, big.port, 9])));

  it('Validate URL: reachable and allowed; inaccessible and forbidden addresses are explained', async () => {
    const ok = await api.json('POST', '/api/website/check', { url: `${site.base}/books/` });
    assert.deepEqual([ok.status, ok.body.reachable, ok.body.allowed, ok.body.kind], [200, true, true, 'page']);
    const missing = await api.json('POST', '/api/website/check', { url: `${site.base}/nothing-here` });
    assert.deepEqual([missing.body.reachable, /404/.test(missing.body.message)], [false, true]);
    const forbidden = await api.json('POST', '/api/website/check', { url: `${site.base}/private/` });
    assert.deepEqual([forbidden.body.allowed, /robots\.txt/.test(forbidden.body.message)], [false, true]);
    const closed = await api.json('POST', '/api/website/check', { url: 'http://127.0.0.1:9/' });
    assert.equal(closed.body.reachable, false);
  });

  it('the whole workflow: discover, select, download, ZIP with the original bytes, folders, Tamil names and a manifest', async () => {
    const s = await search(`${site.base}/`);
    assert.equal(s.status, 'ready', JSON.stringify(s.error));
    assert.ok(s.counts.pagesCrawled >= 10 && s.counts.valid === 13 && s.counts.invalid === 2, JSON.stringify(s.counts));
    assert.equal(byPath(s, site.base, '/private/secret.pdf').selectable, false);
    assert.ok(s.items.find((i) => i.external).selectable === false);
    assert.equal((await api.json('POST', `/api/website/sessions/${s.id}/download`, { ids: [byPath(s, site.base, '/private/secret.pdf').id] })).status, 409, 'a file robots.txt forbids cannot be chosen');
    assert.equal((await api.json('GET', `/api/website/sessions/${s.id}/zip`)).status, 409);

    // Everything except one book.
    const skip = byPath(s, site.base, '/download?id=6&format=pdf').id;
    const ids = s.items.filter((i) => i.selectable && i.id !== skip).map((i) => i.id);
    assert.equal((await api.json('POST', `/api/website/sessions/${s.id}/download`, { ids })).status, 202);
    const done = await wait(s.id);
    assert.equal(done.status, 'done', JSON.stringify(done.zip));
    // Book 5 is the same file as "other.pdf" in category A: it is kept once.
    assert.deepEqual([done.counts.downloaded, done.counts.failed, done.counts.duplicates, done.zip.files], [11, 0, 1, 11]);
    const twins = [byPath(done, site.base, '/download?id=5&format=pdf'), byPath(done, site.base, '/cat-a/other.pdf')].map((i) => i.download.status).sort();
    assert.deepEqual(twins, ['done', 'duplicate']);
    assert.ok(done.counts.downloadedBytes > 11 * 1000 && done.counts.zipBytes > done.counts.downloadedBytes);
    const zip = await getZip(done);
    assert.deepEqual([zip.status, zip.type, zip.bytes.length], [200, 'application/zip', done.zip.size]);
    assert.match(zip.name, /127\.0\.0\.1_PDFs_\d{4}-\d{2}-\d{2}\.zip/);
    const files = await unzip(zip.bytes);
    assert.equal(files.size, 12);
    const names = [...files.keys()];
    assert.ok(names.every((n) => n.startsWith('127.0.0.1/')), 'one folder for the website');
    // Every file byte for byte as the website sent it: nothing formatted, watermarked or compressed.
    const original = (key) => site.pdf[key];
    const find = (suffix) => names.find((n) => n.endsWith(suffix));
    assert.ok(files.get(find('/book-1.pdf')).equals(original('book1')));
    assert.ok(files.get(find(`/${site.tamilName}`)).equals(original('tamil')), 'the Tamil name is kept');
    assert.ok(files.get(find('/a.pdf')).equals(original('a')));
    // Two different files called book.pdf: two names, both files kept.
    const books = names.filter((n) => /\/book( \(\d\))?\.pdf$/.test(n));
    assert.equal(books.length, 2);
    assert.deepEqual(books.map((n) => path.posix.basename(n)).sort(), ['book (2).pdf', 'book.pdf']);
    assert.deepEqual(books.map((n) => files.get(n)).sort(Buffer.compare), [original('cat-a'), original('cat-b')].sort(Buffer.compare));
    const manifest = files.get('127.0.0.1/manifest.csv').toString('utf8');
    assert.ok(manifest.startsWith('\ufeffFile in ZIP,Status,Size (bytes)'));
    assert.match(manifest, /Not selected,.*\/download\?id=6/);
    assert.match(manifest, /robots\.txt does not allow/);
    assert.ok(manifest.includes(site.tamilName));
    assert.equal(manifest.trim().split('\r\n').length, 1 + s.items.length);

    // Choosing more later downloads only the new file and builds a new ZIP.
    const before = site.hits.get('/download?id=1&format=pdf');
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const again = await wait(s.id);
    assert.deepEqual([again.zip.files, again.counts.duplicates], [11, 2], 'book 6 is the same file as other.pdf in category B');
    assert.equal(site.hits.get('/download?id=1&format=pdf'), before, 'files already downloaded are not downloaded again');
  });

  it('one page: only its PDFs; files linked to an internal server come from the website itself, byte for byte', async () => {
    const s = await search(`${site.base}/ebooks/one`);
    assert.equal(s.status, 'ready', JSON.stringify(s.error));
    assert.deepEqual([s.discovery.scope, s.discovery.internalLinks, s.counts.valid], ['page', 2, 4]);
    const linked = s.items.filter((i) => i.linkedAs).map((i) => i.linkedAs).sort();
    assert.deepEqual(linked, ['http://192.168.0.169:5000/store/%E0%AE%A8%E0%AF%82%E0%AE%B2%E0%AF%8D%201.pdf', 'http://fileserver/store/b.pdf']);
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    assert.deepEqual([done.status, done.counts.downloaded, done.counts.failed], ['done', 4, 0]);
    const files = await unzip((await getZip(done)).bytes);
    const names = [...files.keys()];
    assert.ok(files.get(names.find((n) => n.endsWith('/நூல் 1.pdf'))).equals(site.pdf.a), 'the Tamil name and the exact bytes');
    assert.ok(files.get(names.find((n) => n.endsWith('/b.pdf'))).equals(site.pdf.b));
    const manifest = files.get(names.find((n) => n.endsWith('manifest.csv'))).toString('utf8');
    assert.match(manifest, /links it to the internal server address http:\/\/192\.168\.0\.169:5000\//);
  });

  it('broken links: web pages, damaged, interrupted and missing files stay out; an interrupted download is retried; duplicates are found', async () => {
    site.flags.flakyFailures = 1;
    site.flags.alwaysFail = true;
    const s = await search(`${site.base}/broken-list/?port=6379`);
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    const d = (p) => byPath(done, site.base, p).download;
    assert.match(d('/broken/fake.pdf').error, /web page/);
    assert.match(d('/broken/corrupt.pdf').error, /damaged/);
    assert.match(d('/broken/truncated.pdf').error, /interrupted/);
    assert.equal(d('/broken/truncated.pdf').attempts, 3, 'tried again automatically');
    assert.deepEqual([d('/broken/flaky.pdf').status, d('/broken/flaky.pdf').attempts], ['done', 2]);
    assert.equal(d('/broken/unstable.pdf').status, 'failed');
    assert.deepEqual([d('/files/a-copy.pdf').status, d('/files/a.pdf').status].sort(), ['done', 'duplicate'], 'the same file under another address');
    assert.equal(byPath(done, site.base, '/missing.pdf').selectable, false);
    let files = await unzip((await getZip(done)).bytes);
    assert.deepEqual([...files.keys()].map((n) => path.posix.basename(n).replace('a-copy', 'a')).sort(), ['a.pdf', 'b.pdf', 'flaky.pdf', 'manifest.csv']);
    const manifest = files.get('127.0.0.1/manifest.csv').toString();
    assert.match(manifest, /Not included: download failed,.*fake\.pdf.*web page/);
    assert.match(manifest, /Not included: the same file as another one/);

    // The website works again: "Retry failed" brings the rest, and the ZIP is made again.
    site.flags.alwaysFail = false;
    assert.equal((await api.json('POST', `/api/website/sessions/${s.id}/retry`)).status, 202);
    const retried = await wait(s.id);
    assert.equal(byPath(retried, site.base, '/broken/unstable.pdf').download.status, 'done');
    files = await unzip((await getZip(retried)).bytes);
    assert.ok([...files.keys()].some((n) => n.endsWith('/unstable.pdf')));
    assert.equal(retried.counts.failed, 3, JSON.stringify(retried.items.filter((i) => i.download && i.download.status !== 'done').map((i) => [i.url, i.download.status, i.download.error])));
  });

  it('a large PDF (40 MB) is streamed to disk and arrives complete; many files at once', async () => {
    const s = await search(`${big.base}/large-list/`);
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    const files = await unzip((await getZip(done)).bytes);
    assert.ok(files.get('127.0.0.1/large.pdf').equals(big.pdf.large));
    const many = await search(`${site.base}/many/?count=120`);
    assert.equal(many.counts.valid, 120);
    await api.json('POST', `/api/website/sessions/${many.id}/download`, { all: true });
    const all = await wait(many.id);
    assert.deepEqual([all.counts.downloaded, all.zip.files], [120, 120]);
  });

  it('cancelling a search; the list is sent only when it changed; deleting removes every file', async () => {
    const res = await api.json('POST', '/api/website/sessions', { url: `${site.base}/trap/1` });
    await api.json('POST', `/api/website/sessions/${res.body.id}/cancel`);
    const stopped = await wait(res.body.id);
    assert.ok(['cancelled', 'ready'].includes(stopped.status));
    const s = await search(`${site.base}/cat-a/`);
    const same = (await api.json('GET', `/api/website/sessions/${s.id}?rev=${s.rev}`)).body;
    assert.equal(same.items, null);
    const folder = path.join(srv.tempRoot, 'website', s.id);
    assert.ok(await fs.stat(folder));
    assert.equal((await api.json('DELETE', `/api/website/sessions/${s.id}`)).status, 204);
    await assert.rejects(fs.stat(folder));
    assert.equal((await api.json('GET', `/api/website/sessions/${s.id}`)).status, 404);
    assert.equal((await api.json('POST', '/api/website/sessions/nope/download', { all: true })).status, 404);
  });

  it('temporary files: no partial download is left; idle sessions and all sessions at shutdown are removed', async () => {
    site.flags.alwaysFail = true;
    const s = await search(`${site.base}/broken-list/?port=6379`);
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    assert.ok(done.counts.failed >= 3, JSON.stringify(done.counts));
    const folder = path.join(srv.tempRoot, 'website', s.id);
    const files = await fs.readdir(path.join(folder, 'files'));
    assert.ok(!files.some((f) => f.endsWith('.part')), files.join(', '));
    assert.equal(files.length, done.counts.downloaded, 'only the finished PDFs stay until the ZIP is collected');
    const { sweepWebsites, deleteAllWebsites } = await import('../server/website/sessions.js');
    const { config } = await import('../server/config.js');
    await sweepWebsites(Date.now() + config.cleanup.batchIdleMs - 60_000);
    assert.ok(await fs.stat(folder), 'a session in use is kept');
    await sweepWebsites(Date.now() + config.cleanup.batchIdleMs + 1000);
    await assert.rejects(fs.stat(folder), 'an idle session is removed with its files');
    const other = await search(`${site.base}/cat-a/`);
    await deleteAllWebsites(); // what the server does when it stops
    await assert.rejects(fs.stat(path.join(srv.tempRoot, 'website', other.id)));
    assert.equal((await api.json('GET', `/api/website/sessions/${other.id}`)).status, 404);
    site.flags.alwaysFail = true;
  });

  it('no server paths in any answer', async () => {
    const s = await search(`${site.base}/cat-b/`);
    await api.json('POST', `/api/website/sessions/${s.id}/download`, { all: true });
    const done = await wait(s.id);
    const text = JSON.stringify(done);
    assert.ok(!text.includes(srv.tempRoot) && !text.includes(path.sep === '\\' ? 'Temp' : '/tmp/') && !/"file"/.test(text), text.slice(0, 300));
  });
});
