import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { localPolicy, makePdf, startMockWebsite } from './helpers/mockWebsite.js';

/** Phase 8, the parts on their own: addresses, robots.txt, pages, names, discovery, ZIP. */
process.env.WEBSITE_DELAY_MS = '0';
const { checkUrl, createAgents, defaultPolicy, fetchSafely, isInternalHost, isPublicAddress } = await import('../server/website/net.js');
const { parseRobots, rulesFor } = await import('../server/website/robots.js');
const { readPage, decodeHtml } = await import('../server/website/html.js');
const { createNamer, nameFromDisposition, nameFromUrl, safePart, safePdfName } = await import('../server/website/names.js');
const { canonical, discover, looksLikePdf, scopeOf, throughWebsite } = await import('../server/website/discover.js');
const { verifyZip, writeZip } = await import('../server/website/zip.js');

let site;
let agents;
let dir;
before(async () => {
  site = await startMockWebsite();
  agents = createAgents();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-website-'));
});
after(async () => {
  agents.destroy();
  await site.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('addresses that must never be contacted', () => {
  it('private, local, reserved and cloud metadata addresses', () => {
    for (const ip of ['127.0.0.1', '127.8.9.1', '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.100.100.200', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '::1', '::', 'fe80::1', 'fd00:ec2::254', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', 'ff02::1']) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.215.14', '2606:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicAddress(ip), true, ip);
  });

  it('URLs: other schemes, credentials, local names, hidden IP forms, unusual ports', () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.org/a.pdf', 'gopher://example.org', 'http://user:pw@example.org/', 'http://localhost/', 'http://printer.local/', 'http://metadata.google.internal/',
      'http://intranet/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/', 'http://[::1]/', 'http://[::ffff:169.254.169.254]/', 'http://169.254.169.254/latest/meta-data/', 'https://example.org:22/', 'http://example.org:6379/']) {
      assert.throws(() => checkUrl(url), { name: 'WebsiteError' }, url);
    }
    for (const url of ['https://example.org/books', 'http://www.example.org:8080/a.pdf']) assert.equal(checkUrl(url).href.startsWith('http'), true);
  });

  it('a name that resolves to a private address is refused when connecting (DNS rebinding)', async () => {
    const policy = { ...defaultPolicy, lookup: (host, cb) => cb(null, [{ address: '10.0.0.7', family: 4 }]) };
    await assert.rejects(fetchSafely('http://books.example.org/', { policy, agents }), /private or local network/);
    const mixed = { ...defaultPolicy, lookup: (host, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }, { address: '127.0.0.1', family: 4 }]) };
    await assert.rejects(fetchSafely('http://books.example.org/', { policy: mixed, agents }), /private or local network/);
  });

  it('the real default policy refuses this computer itself', async () => {
    await assert.rejects(fetchSafely(`${site.base}/`, { agents }), { code: 'BLOCKED_URL' });
  });

  it('redirects: every destination is checked; loops and long chains are stopped', async () => {
    const policy = localPolicy([site.port]);
    const ok = await fetchSafely(`${site.base}/redirect/b.pdf`, { policy, agents });
    ok.raw.resume();
    assert.deepEqual([ok.status, ok.url], [200, `${site.base}/files/b.pdf`]);
    await assert.rejects(fetchSafely(`${site.base}/redirect/metadata.pdf`, { policy, agents }), { code: 'BLOCKED_URL' });
    await assert.rejects(fetchSafely(`${site.base}/redirect/local.pdf?port=6379`, { policy, agents }), { code: 'BLOCKED_URL' });
    await assert.rejects(fetchSafely(`${site.base}/redirect/loop.pdf`, { policy, agents }), { code: 'REDIRECT_LOOP' });
  });

  it('a server that does not answer is given up after the timeout', async () => {
    const silent = http.createServer(() => {});
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    const { port } = silent.address();
    const started = Date.now();
    await assert.rejects(fetchSafely(`http://127.0.0.1:${port}/`, { policy: localPolicy([port]), agents, timeoutMs: 300 }), { code: 'TIMEOUT' });
    assert.ok(Date.now() - started < 3000);
    silent.closeAllConnections();
    await new Promise((r) => silent.close(r));
  });
  it('a compressed answer cut off by the website does not stop the program', async () => {
    // Found on a real website: a Brotli answer whose connection was closed early.
    const zlib = await import('node:zlib');
    const { randomBytes } = await import('node:crypto');
    const packed = zlib.brotliCompressSync(Buffer.from(`<html>${randomBytes(100_000).toString('hex')}</html>`));
    const cut = http.createServer((req, res) => {
      res.writeHead(req.url === '/moved' ? 302 : 200, { 'Content-Type': 'text/html', 'Content-Encoding': 'br', 'Content-Length': String(packed.length * 2), ...(req.url === '/moved' ? { Location: '/gone' } : {}) });
      res.write(packed.subarray(0, Math.floor(packed.length / 2)), () => setTimeout(() => res.socket.destroy(), 30));
    });
    await new Promise((r) => cut.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${cut.address().port}`;
    const policy = localPolicy([cut.address().port]);
    const { readStart, readBody } = await import('../server/website/net.js');
    try {
      await fetchSafely(`${base}/a`, { policy, agents }); // body never read
      const start = await readStart((await fetchSafely(`${base}/b`, { policy, agents })).body, 64);
      assert.equal(start.subarray(0, 6).toString(), '<html>');
      await assert.rejects(readBody((await fetchSafely(`${base}/c`, { policy, agents })).body, 1e7), { code: 'ECONNRESET' }); // the reader is told
      const moved = await fetchSafely(`${base}/moved`, { policy, agents }); // a redirect whose body breaks, then a broken page
      assert.deepEqual(moved.redirects, [`${base}/gone`]);
      await assert.rejects(readBody(moved.body, 1e7));
      await new Promise((r) => setTimeout(r, 200)); // late errors would arrive here
    } finally {
      cut.closeAllConnections();
      await new Promise((r) => cut.close(r));
    }
  });
});

describe('politeness', () => {
  it('a pause between requests to the same website, and a single longer pause when the website asks for it', async () => {
    const { createPacer, retryAfter } = await import('../server/website/net.js');
    const pacer = createPacer(40);
    let t = Date.now();
    for (let i = 0; i < 4; i += 1) await pacer.wait('a.org');
    assert.ok(Date.now() - t >= 110, 'three pauses of 40 ms');
    await pacer.wait('b.org');
    pacer.pause('a.org', 300);
    t = Date.now();
    await pacer.wait('a.org');
    assert.ok(Date.now() - t >= 250);
    t = Date.now();
    await pacer.wait('a.org');
    assert.ok(Date.now() - t < 120, 'only once');
    assert.deepEqual([retryAfter({ 'retry-after': '3' }), retryAfter({}), retryAfter({ 'retry-after': '0' })], [3000, 2000, 0]);
  });
});

describe('robots.txt', () => {
  const rules = (text, name) => rulesFor(parseRobots(text), name);
  it('longest rule wins, Allow wins ties, wildcards and $', () => {
    const r = rules('User-agent: *\nDisallow: /private/\nAllow: /private/open/\nDisallow: /*.cgi$\nDisallow: /search\nCrawl-delay: 2\nSitemap: https://x.org/sitemap.xml');
    const ok = (p) => r.isAllowed(`https://x.org${p}`);
    assert.deepEqual([ok('/books/a.pdf'), ok('/private/a.pdf'), ok('/private/open/a.pdf'), ok('/run.cgi'), ok('/run.cgi?x'), ok('/search?q=a'), ok('/robots.txt')], [true, false, true, false, true, false, true]);
    assert.equal(r.delay, 2000);
    assert.deepEqual(r.sitemaps, ['https://x.org/sitemap.xml']);
  });
  it('a group for this program replaces the general one; "Disallow: /" forbids everything', () => {
    const text = 'User-agent: *\nDisallow: /\n\nUser-agent: CICT-Document-Formatter\nUser-agent: other\nDisallow: /tmp/';
    assert.equal(rules(text).isAllowed('https://x.org/books/'), true);
    assert.equal(rules(text).isAllowed('https://x.org/tmp/a'), false);
    assert.equal(rules('User-agent: *\nDisallow: /').isAllowed('https://x.org/a.pdf'), false);
    assert.equal(rules('User-agent: *\nDisallow:').isAllowed('https://x.org/a.pdf'), true);
    assert.equal(rules('# nothing').isAllowed('https://x.org/a.pdf'), true);
  });
});

describe('reading pages', () => {
  it('links of every kind, entities, base, nofollow, refresh, scripts', () => {
    const page = readPage(`<html><head><title> Tamil &amp; books </title><base href="https://lib.org/root/"><meta http-equiv="refresh" content="5; url=/next"></head><body>
      <a href="a.pdf?x=1&amp;y=2">Book <b>one</b></a><a href="/dl" download>Get</a><area href="/map.pdf"><iframe src="/viewer?file=/f/b.pdf"></iframe>
      <embed src="e.pdf" type="application/pdf"><object data="o.pdf"></object><link rel="next" href="?page=2"><span data-file="/files/c.pdf"></span>
      <a href="javascript:void(0)" onclick="open('/js/d.pdf')">JS</a><script>var x = {"url":"\\/books\\/e.pdf"};</script><!-- <a href="/hidden.pdf"> --></body></html>`);
    assert.equal(page.title, 'Tamil & books');
    assert.equal(page.base, 'https://lib.org/root/');
    assert.equal(page.refresh, '/next');
    const hrefs = page.links.map((l) => l.href);
    for (const h of ['a.pdf?x=1&y=2', '/dl', '/map.pdf', '/viewer?file=/f/b.pdf', 'e.pdf', 'o.pdf', '?page=2', '/files/c.pdf']) assert.ok(hrefs.includes(h), h);
    assert.ok(!hrefs.includes('/hidden.pdf'), 'comments are not links');
    assert.equal(page.links[0].text, 'Book one');
    assert.equal(page.links[1].download, true);
    assert.deepEqual(page.pdfStrings.sort(), ['/books/e.pdf', '/js/d.pdf']);
    assert.equal(readPage('<meta name="robots" content="noindex, nofollow"><a href="/x">x</a>').nofollow, true);
  });
  it('character sets: header, meta, Tamil text', () => {
    const tamil = '<title>திருக்குறள்</title>';
    assert.equal(readPage(decodeHtml(Buffer.from(tamil), 'text/html; charset=utf-8')).title, 'திருக்குறள்');
    assert.equal(decodeHtml(Buffer.from([0x3c, 0x6d, 0x65, 0x74, 0x61, 0x20, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65, 0x74, 0x3d, 0x22, 0x77, 0x69, 0x6e, 0x64, 0x6f, 0x77, 0x73, 0x2d, 0x31, 0x32, 0x35, 0x32, 0x22, 0x3e, 0xe9])).at(-1), 'é');
  });
  it('which addresses are PDFs, and one form for the same address', () => {
    const is = (u, link) => looksLikePdf(new URL(u), link);
    assert.deepEqual([is('https://x.org/a.PDF'), is('https://x.org/get?file=b.pdf'), is('https://x.org/%E0%AE%A4.pdf'), is('https://x.org/dl/3', { type: 'application/pdf' }), is('https://x.org/book/3'), is('https://x.org/pdf-guide.html')], [true, true, true, true, false, false]);
    assert.equal(canonical('HTTP://WWW.X.ORG:80/a.pdf?utm_source=m&id=2#p3').href, 'http://www.x.org/a.pdf?id=2');
    assert.equal(canonical('mailto:a@b.org'), null);
  });
});

describe('file names', () => {
  it('folders, "..", drive letters, control characters and reserved names are removed; Tamil stays', () => {
    assert.equal(safePdfName('../../etc/passwd'), 'etc passwd.pdf');
    assert.equal(safePdfName('..\\..\\windows\\system32\\evil.exe'), 'windows system32 evil.exe.pdf');
    assert.equal(safePdfName('C:\\boot.ini'), 'C boot.ini.pdf');
    assert.equal(safePdfName('CON.pdf'), '_CON.pdf');
    assert.equal(safePdfName('a\u0000b\u202ecod.pdf'), 'abcod.pdf');
    assert.equal(safePdfName('...'), 'document.pdf');
    assert.equal(safePdfName('திருக்குறள் உரை.PDF'), 'திருக்குறள் உரை.pdf');
    assert.equal(safePdfName('report.pdf.pdf'), 'report.pdf');
    assert.ok(Buffer.byteLength(safePdfName('அ'.repeat(400))) <= 180);
    assert.equal(safePart('  .hidden.  '), 'hidden');
  });
  it('names from Content-Disposition and from the address', () => {
    assert.equal(nameFromDisposition(`attachment; filename*=UTF-8''${encodeURIComponent('நூல் 1.pdf')}; filename="x.pdf"`), 'நூல் 1.pdf');
    assert.equal(nameFromDisposition('attachment; filename="a \\"b\\".pdf"'), 'a "b".pdf');
    assert.equal(nameFromDisposition(`attachment; filename="${Buffer.from('நூல்.pdf').toString('latin1')}"`), 'நூல்.pdf');
    assert.equal(nameFromDisposition('inline'), null);
    assert.equal(nameFromUrl('https://x.org/books/%E0%AE%A8%E0%AF%82%E0%AE%B2%E0%AF%8D.pdf'), 'நூல்.pdf');
    assert.equal(nameFromUrl('https://x.org/get?file=dir/book.pdf'), 'book.pdf');
  });
  it('the same name twice in a folder gets a number; case does not count', () => {
    const name = createNamer();
    assert.deepEqual([name('s', 'book.pdf'), name('s', 'Book.PDF'), name('s', 'book.pdf'), name('t', 'book.pdf')], ['book.pdf', 'Book (2).PDF', 'book (3).pdf', 'book.pdf']);
  });
});

describe('discovery on a website', () => {
  const run = (url, limits, scope) => discover(url, { policy: localPolicy([site.port]), agents, limits, scope });

  it('direct links, nested listings, pagination, download routes, scripts; robots.txt and other websites respected', async () => {
    const r = await run(`${site.base}/`);
    assert.equal(r.state.scope, 'site', 'the home page: the whole website');
    const found = new Map(r.candidates.map((c) => [c.url.replace(site.base, ''), c]));
    for (let i = 1; i <= 6; i += 1) assert.equal(found.get(`/download?id=${i}&format=pdf`)?.status, 'ready', `book ${i} through three listing pages`);
    assert.equal(found.get('/download?id=1&format=pdf').fileName, 'book-1.pdf');
    assert.equal(found.get('/files/a.pdf').links, 2, 'the same address twice is one candidate');
    assert.equal(found.get('/files/a.pdf').size, site.pdf.a.length);
    assert.equal(found.get('/tamil/script-link.pdf').status, 'ready');
    assert.equal(found.get(`/tamil/${encodeURIComponent(site.tamilName)}`).fileName, site.tamilName);
    assert.equal(found.get('/private/secret.pdf').status, 'blocked');
    assert.equal(site.hits.get('/private/secret.pdf') ?? 0, 0, 'a forbidden file is never requested');
    const other = r.candidates.find((c) => c.external);
    assert.ok(other && other.status === 'blocked', 'another website is listed, but not crawled');
    assert.ok(!r.pages.some((p) => p.url.includes('other.example')));
    assert.ok(!site.hits.has('/style.css') && !site.hits.has('/logo.png'), 'no style sheets or pictures');
  });

  it('broken links are recognised before anything is downloaded', async () => {
    const r = await run(`${site.base}/broken-list/?port=6379`);
    const status = Object.fromEntries(r.candidates.map((c) => [c.url.replace(site.base, ''), c.status]));
    assert.equal(status['/broken/fake.pdf'], 'ready', 'a fake PDF is caught when it is downloaded');
    assert.equal(status['/missing.pdf'], 'unreachable');
    assert.equal(status['/redirect/loop.pdf'], 'unreachable');
    assert.equal(status['/redirect/metadata.pdf'], 'blocked');
    assert.equal(status['/redirect/local.pdf?port=6379'], 'blocked');
    assert.equal(status['/redirect/b.pdf'], 'duplicate', 'a redirect to a file that is linked as well');
  });

  it('endless pages are stopped by the limits; no page is read twice', async () => {
    site.hits.clear();
    const r = await run(`${site.base}/trap/1`, { pages: 15, depth: 50 }, 'site');
    assert.equal(r.pages.length, 15);
    assert.equal(r.state.stoppedBy, 'pages');
    assert.ok([...site.hits].filter(([k]) => k.startsWith('/trap/')).every(([, n]) => n === 1));
    const deep = await run(`${site.base}/trap/100`, { pages: 500, depth: 3 }, 'site');
    assert.equal(deep.pages.length, 1 + 2 + 2 + 2, 'three levels below the start page, two links each');
  });

  it('robots.txt that forbids everything, or cannot be read: nothing is visited', async () => {
    const closed = await startMockWebsite({ robots: 'User-agent: *\nDisallow: /' });
    await assert.rejects(discover(`${closed.base}/`, { policy: localPolicy([closed.port]), agents }), { code: 'ROBOTS' });
    assert.deepEqual([...closed.hits.keys()], ['/robots.txt']);
    await closed.close();
    const failing = await startMockWebsite({ robots: { status: 500, text: 'error' } });
    await assert.rejects(discover(`${failing.base}/`, { policy: localPolicy([failing.port]), agents }), /does not allow automated access/);
    await failing.close();
    const none = await startMockWebsite({ robots: null });
    assert.ok((await discover(`${none.base}/files/a.pdf`, { policy: localPolicy([none.port]), agents })).candidates.length === 1, 'no robots.txt: allowed; a PDF address is found as itself');
    await none.close();
  });

  it('the address of one page searches that page alone: its PDFs, its next pages and its download links', async () => {
    site.hits.clear();
    const r = await run(`${site.base}/ebooks/one`);
    assert.equal(r.state.scope, 'page');
    const found = new Map(r.candidates.map((c) => [c.url.replace(site.base, ''), c]));
    assert.deepEqual([...found.keys()].sort(), [`/store/${encodeURIComponent('நூல் 1.pdf')}`, '/store/b.pdf', '/download?id=3&format=pdf', '/files/c.pdf'].sort());
    for (const c of found.values()) assert.equal(c.status, 'ready', c.url);
    assert.deepEqual(r.pages.map((p) => p.url.replace(site.base, '')), ['/ebooks/one', '/ebooks/one?page=2'], 'only the page and its next page are read');
    for (const p of ['/about', '/books/', '/cat-a/', '/tamil/', '/files/b.pdf']) assert.equal(site.hits.get(p) ?? 0, 0, `${p} is not visited`);
    assert.equal(site.hits.get('/ebooks/one/notes'), 1, 'a download-looking link is opened once, and not read as a page');
  });

  it('a PDF linked to an internal server address is asked of the website itself, never of that address', async () => {
    const r = await run(`${site.base}/ebooks/one`);
    const tamil = r.candidates.find((c) => c.linkedAs?.startsWith('http://192.168.0.169:5000/'));
    assert.equal(tamil.url, `${site.base}/store/${encodeURIComponent('நூல் 1.pdf')}`);
    assert.equal(tamil.external, false);
    assert.equal(tamil.size, site.pdf.a.length);
    assert.equal(r.candidates.find((c) => c.url.endsWith('/store/b.pdf')).linkedAs, 'http://fileserver/store/b.pdf');
    assert.equal(r.state.internalLinks, 2);
    // The rules themselves, which need no network.
    for (const host of ['192.168.0.169', '10.1.2.3', '127.0.0.1', 'localhost', 'fileserver', 'nas.local', '[::1]']) assert.equal(isInternalHost(host), true, host);
    for (const host of ['library.cict.in', '8.8.8.8', 'example.org']) assert.equal(isInternalHost(host), false, host);
    const page = new URL('https://library.cict.in/ebooks/tolkappiyam');
    assert.equal(throughWebsite(new URL('http://192.168.0.169:5000/41rarebooks/a%20b.pdf'), page).href, 'https://library.cict.in/41rarebooks/a%20b.pdf');
    assert.equal(throughWebsite(new URL('https://other.example/a.pdf'), page), null, 'another public website is not rewritten');
    assert.deepEqual(['/', '/index.html', '/ebooks/tolkappiyam', '/ebooks/'].map((p) => scopeOf(new URL(p, 'https://library.cict.in'))), ['site', 'site', 'page', 'page']);
  });

  it('an internal link that the public website cannot deliver is reported as such, not offered, and the internal address is never contacted', async () => {
    const r = await run(`${site.base}/ebooks/inside`);
    assert.equal(r.candidates.length, 2);
    for (const c of r.candidates) {
      assert.equal(c.status, 'internal', c.reason);
      assert.match(c.reason, /internal server address (192\.168\.0\.169:5000|10\.9\.8\.7).*only works inside the publisher's own network.*did not deliver it/);
    }
    assert.match(r.candidates.find((c) => c.url.endsWith('/vault/rare.pdf')).reason, /status 404/);
    assert.match(r.candidates.find((c) => c.url.endsWith('/vault/err.pdf')).reason, /status 500/);
    assert.deepEqual([scopeOf(new URL('https://library.cict.in/?p=12')), scopeOf(new URL('https://library.cict.in/'))], ['page', 'site'], 'the home address with a query is one page');
  });

  it('an inaccessible website is reported', async () => {
    await assert.rejects(discover('http://127.0.0.1:9/', { policy: localPolicy([9]), agents }), { code: 'UNREACHABLE' });
  });
});

describe('ZIP archive', () => {
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  it('Tamil and Unicode names, the same bytes, read back by an independent ZIP reader', async () => {
    const files = [['site/திருக்குறள் உரை.pdf', await makePdf('a')], ['site/Ünïcödé — 書.pdf', await makePdf('b')], ['site/folder/book.pdf', await makePdf('c')], ['site/folder/book (2).pdf', await makePdf('d')]];
    const entries = [];
    for (const [i, [name, bytes]] of files.entries()) {
      const file = path.join(dir, `f${i}.pdf`);
      await fs.writeFile(file, bytes);
      entries.push({ name, file, size: bytes.length, sha256: sha(bytes) });
    }
    const target = path.join(dir, 'a.zip');
    await writeZip(target, entries, [{ name: 'site/manifest.csv', data: '\ufeffFile\r\n' }]);
    await verifyZip(target, new Map(entries.map((e) => [e.name, e.sha256])), ['site/manifest.csv']);
    // Read with yauzl directly as well: names, flags and contents.
    const seen = await new Promise((resolve, reject) => {
      const out = {};
      yauzl.open(target, { lazyEntries: true }, (err, zip) => {
        if (err) return reject(err);
        zip.on('entry', (e) => zip.openReadStream(e, (x, s) => {
          const parts = [];
          s.on('data', (c) => parts.push(c));
          s.on('end', () => {
            out[e.fileName] = { bytes: Buffer.concat(parts), utf8: Boolean(e.generalPurposeBitFlag & 0x800), method: e.compressionMethod };
            zip.readEntry();
          });
        }));
        zip.on('end', () => resolve(out));
        zip.readEntry();
      });
    });
    for (const [name, bytes] of files) {
      assert.ok(seen[name].bytes.equals(bytes), name);
      assert.equal(seen[name].method, 0, 'stored, not compressed again');
      assert.equal(seen[name].utf8, true, 'names marked as UTF-8');
    }
  });
  it('a damaged or changed archive is noticed', async () => {
    const bytes = await makePdf('x');
    const file = path.join(dir, 'x.pdf');
    await fs.writeFile(file, bytes);
    const target = path.join(dir, 'b.zip');
    await writeZip(target, [{ name: 's/x.pdf', file, size: bytes.length }]);
    await assert.rejects(verifyZip(target, new Map([['s/x.pdf', '0'.repeat(64)]])), /not identical/);
    await assert.rejects(verifyZip(target, new Map([['s/x.pdf', sha(bytes)], ['s/y.pdf', sha(bytes)]])), /missing/);
    const zip = await fs.readFile(target);
    await fs.writeFile(target, zip.subarray(0, zip.length - 30));
    await assert.rejects(verifyZip(target, new Map([['s/x.pdf', sha(bytes)]])), /ZIP/);
  });
  it('a large collection: 400 files', async () => {
    const bytes = await makePdf('many');
    const file = path.join(dir, 'm.pdf');
    await fs.writeFile(file, bytes);
    const entries = Array.from({ length: 400 }, (_, i) => ({ name: `s/file ${i + 1}.pdf`, file, size: bytes.length, sha256: sha(bytes) }));
    const target = path.join(dir, 'c.zip');
    const { size } = await writeZip(target, entries);
    assert.ok(size > 400 * bytes.length);
    assert.equal((await verifyZip(target, new Map(entries.map((e) => [e.name, e.sha256])))).files, 400);
  });
});
