import http from 'node:http';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';

/**
 * A small digital library on this computer, for the Phase 8 tests: listing pages with
 * pagination, book pages with download routes, direct links, redirects, duplicates, broken and
 * disguised PDFs, an endless chain of pages, files that robots.txt forbids, and Tamil names.
 */

/** A valid PDF with its own text; `padding` adds a stream of that many bytes, for large files. */
export async function makePdf(text, { pages = 1, padding = 0 } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle(text);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i += 1) doc.addPage([300, 400]).drawText(`${text} ${i + 1}`, { x: 20, y: 200, size: 14, font });
  if (padding) doc.catalog.set(PDFName.of('Padding'), doc.context.register(doc.context.stream(Buffer.alloc(padding, 37))));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

export async function startMockWebsite({ robots = 'User-agent: *\nDisallow: /private/\n', largeBytes = 0 } = {}) {
  const pdf = {};
  for (const name of ['a', 'b', 'c', 'book1', 'book2', 'book3', 'book4', 'book5', 'book6', 'cat-a', 'cat-b', 'tamil', 'flaky', 'secret', 'extra']) pdf[name] = await makePdf(`Document ${name}`);
  if (largeBytes) pdf.large = await makePdf('Large document', { padding: largeBytes });
  const hits = new Map();
  const flags = { flakyFailures: 1, alwaysFail: true };
  const tamilName = 'திருக்குறள் உரை.pdf';

  let req;
  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...extra });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  const sendPdf = (res, bytes, extra = {}) => send(res, 200, 'application/pdf', bytes, extra);

  const server = http.createServer((request, res) => {
    req = request;
    const url = new URL(req.url, 'http://x');
    const key = url.pathname + url.search;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    const p = url.pathname;
    const head = req.method === 'HEAD';
    if (head && p.startsWith('/download')) return send(res, 405, 'text/plain', ''); // some servers refuse HEAD
    if (head && ['/broken/truncated.pdf', '/broken/flaky.pdf'].includes(p)) return send(res, 200, 'application/pdf', Buffer.alloc(0), { 'Content-Length': String(pdf.c.length) });
    if (p === '/robots.txt') return robots === null ? send(res, 404, 'text/plain', 'not found') : send(res, robots.status ?? 200, 'text/plain', robots.text ?? robots);
    if (p === '/') {
      return send(res, 200, 'text/html; charset=utf-8', page('Digital library', `
        <a href="/books/">All books</a> <a href="/about">About</a> <a href="mailto:x@example.org">Mail</a>
        <a href="${url.searchParams.get('external') ?? 'http://other.example/'}files/elsewhere.pdf">A PDF on another website</a>
        <a href="${url.searchParams.get('external') ?? 'http://other.example/'}library/">Another website</a>
        <a href="/files/a.pdf">Document A</a> <a href="/files/a.pdf#page=2">Document A again</a>
        <a href="/private/secret.pdf">Secret</a> <a href="/trap/1">Archive</a>
        <a href="/cat-a/">Category A</a> <a href="/cat-b/">Category B</a> <a href="/tamil/">தமிழ் நூல்கள்</a>
        <a href="/style.css">style</a> <img src="/logo.png">`));
    }
    // One page of a library: its PDFs linked to an internal server address (as on a public site
    // whose files are served under the same path), a next page, a download route, and links that
    // a search of this page alone must not follow.
    if (p === '/ebooks/one') {
      const n = Number(url.searchParams.get('page') ?? 1);
      const links = n === 1
        ? `<a href="http://192.168.0.169:5000/store/${encodeURIComponent('நூல் 1.pdf')}">நூல் 1</a> <a href="http://fileserver/store/b.pdf">B</a>
           <a href="/download?id=3&amp;format=pdf">Download</a> <a href="/ebooks/one/notes">Download notes</a>
           <a href="/about">About</a> <a href="/books/">All books</a> <a href="/cat-a/">Category A</a> <a rel="next" href="/ebooks/one?page=2">Next</a>`
        : '<a href="/files/c.pdf">C</a> <a href="/ebooks/one">Back</a>';
      return send(res, 200, 'text/html; charset=utf-8', page(`One page ${n}`, links));
    }
    // A page whose files live only on the publisher's internal server: the website itself has none of them.
    if (p === '/ebooks/inside') return send(res, 200, 'text/html', page('Inside only', '<a href="http://192.168.0.169:5000/vault/rare.pdf">Download</a> <a href="http://10.9.8.7/vault/err.pdf">Download</a>'));
    if (p === '/vault/err.pdf') return send(res, 500, 'application/json', '{"error":"stat failed"}');
    if (p === '/ebooks/one/notes') return send(res, 200, 'text/html', page('Notes', '<a href="/files/b.pdf">B elsewhere</a> <a href="/tamil/">Tamil</a>'));
    if (decodeURIComponent(p) === '/store/நூல் 1.pdf') return sendPdf(res, pdf.a);
    if (p === '/store/b.pdf') return sendPdf(res, pdf.b);
    if (p === '/files/c.pdf') return sendPdf(res, pdf.c);
    if (p === '/about') return send(res, 200, 'text/html', page('About', '<p>About this library</p><a href="/">Home</a>'));
    if (p === '/books/') {
      const n = Number(url.searchParams.get('page') ?? 1);
      const items = [2 * n - 1, 2 * n].map((i) => `<li><a href="/books/item/${i}">Book ${i}</a></li>`).join('');
      const next = n < 3 ? `<a rel="next" href="/books/?page=${n + 1}">Next</a>` : '';
      return send(res, 200, 'text/html', page(`Books, page ${n}`, `<ul>${items}</ul>${next}`));
    }
    const item = /^\/books\/item\/(\d+)$/.exec(p);
    if (item) return send(res, 200, 'text/html', page(`Book ${item[1]}`, `<a href="/download?id=${item[1]}&amp;format=pdf">Download</a> <a href="/books/">Back</a>`));
    if (p === '/download') {
      const id = url.searchParams.get('id');
      if (!pdf[`book${id}`]) return send(res, 404, 'text/html', page('Not found', ''));
      return sendPdf(res, pdf[`book${id}`], { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="book-${id}.pdf"` });
    }
    if (p === '/files/a.pdf') return sendPdf(res, pdf.a);
    if (p === '/files/a-copy.pdf') return sendPdf(res, pdf.a); // the same file under another address
    if (p === '/files/b.pdf') return sendPdf(res, pdf.b);
    if (p === '/redirect/b.pdf') return send(res, 302, 'text/html', '', { Location: '/files/b.pdf' });
    if (p === '/redirect/loop.pdf') return send(res, 302, 'text/html', '', { Location: '/redirect/loop2.pdf' });
    if (p === '/redirect/loop2.pdf') return send(res, 302, 'text/html', '', { Location: '/redirect/loop.pdf' });
    if (p === '/redirect/metadata.pdf') return send(res, 302, 'text/html', '', { Location: 'http://169.254.169.254/latest/meta-data/x.pdf' });
    if (p === '/redirect/local.pdf') return send(res, 302, 'text/html', '', { Location: `http://127.0.0.1:${url.searchParams.get('port') ?? 9}/x.pdf` });
    if (p === '/broken/fake.pdf') return send(res, 200, 'application/pdf', page('Please log in', '<form>Login</form>'));
    if (p === '/broken/corrupt.pdf') return send(res, 200, 'application/pdf', Buffer.from('%PDF-1.7\n1 0 obj << /Broken \n%% nothing readable here\n'.repeat(20) + '%%EOF\n'));
    if (p === '/broken/truncated.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.c.length });
      res.write(pdf.c.subarray(0, Math.floor(pdf.c.length / 2)));
      return setTimeout(() => res.destroy(), 20);
    }
    if (p === '/broken/flaky.pdf') {
      if (flags.flakyFailures > 0) {
        flags.flakyFailures -= 1;
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.flaky.length });
        res.write(pdf.flaky.subarray(0, 200));
        return setTimeout(() => res.destroy(), 20);
      }
      return sendPdf(res, pdf.flaky);
    }
    if (p === '/broken/unstable.pdf') {
      if (flags.alwaysFail) return send(res, 503, 'text/html', page('Busy', ''), { 'Retry-After': '0' });
      return sendPdf(res, pdf.extra);
    }
    if (p === '/missing.pdf') return send(res, 404, 'text/html', page('Not found', ''));
    if (p === '/private/secret.pdf') return sendPdf(res, pdf.secret);
    const trap = /^\/trap\/(\d+)$/.exec(p);
    if (trap) return send(res, 200, 'text/html', page(`Archive ${trap[1]}`, `<a href="/trap/${Number(trap[1]) + 1}">More archive</a> <a href="/trap/${Number(trap[1]) + 1}?sort=b">Sorted</a>`));
    if (p === '/cat-a/' || p === '/cat-b/') {
      const which = p.slice(1, -1);
      return send(res, 200, 'text/html', page(`Category ${which.slice(-1).toUpperCase()}`, `<a href="/${which}/book.pdf">book.pdf</a> <a href="/${which}/other.pdf">other</a>`));
    }
    if (p === '/cat-a/book.pdf') return sendPdf(res, pdf['cat-a']);
    if (p === '/cat-b/book.pdf') return sendPdf(res, pdf['cat-b']);
    if (p === '/cat-a/other.pdf') return sendPdf(res, pdf.book5);
    if (p === '/cat-b/other.pdf') return sendPdf(res, pdf.book6);
    if (p === '/tamil/') return send(res, 200, 'text/html', page('தமிழ் நூல்கள்', `<a href="/tamil/${encodeURIComponent(tamilName)}">திருக்குறள்</a> <script>var file = "/tamil/script-link.pdf";</script>`));
    if (decodeURIComponent(p) === `/tamil/${tamilName}`) return sendPdf(res, pdf.tamil);
    if (p === '/tamil/script-link.pdf') return sendPdf(res, pdf.extra);
    if (p === '/broken-list/') return send(res, 200, 'text/html', page('Broken files', ['/broken/fake.pdf', '/broken/corrupt.pdf', '/broken/truncated.pdf', '/broken/flaky.pdf', '/broken/unstable.pdf', '/missing.pdf', '/redirect/b.pdf', '/files/b.pdf', '/files/a-copy.pdf', '/files/a.pdf', '/redirect/loop.pdf', '/redirect/metadata.pdf', `/redirect/local.pdf?port=${url.searchParams.get('port') ?? 9}`].map((h) => `<a href="${h}">${h}</a>`).join(' ')));
    if (p === '/large.pdf' && pdf.large) return sendPdf(res, pdf.large);
    if (p === '/large-list/') return send(res, 200, 'text/html', page('Large', '<a href="/large.pdf">Large</a>'));
    if (p === '/many/') {
      const count = Number(url.searchParams.get('count') ?? 50);
      return send(res, 200, 'text/html', page('Many', Array.from({ length: count }, (_, i) => `<a href="/many/file-${i + 1}.pdf">File ${i + 1}</a>`).join(' ')));
    }
    const many = /^\/many\/file-(\d+)\.pdf$/.exec(p);
    if (many) return sendPdf(res, Buffer.concat([pdf.a.subarray(0, pdf.a.length - 6), Buffer.from(`\n%${many[1]}\n%%EOF\n`)]));
    return send(res, 404, 'text/html', page('Not found', ''));
  });
  server.keepAliveTimeout = 30_000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    pdf,
    hits,
    flags,
    tamilName,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** Network policy for tests: only these ports on this computer may be contacted. */
export function localPolicy(ports, names = {}) {
  return {
    // checkUrl asks about the port of a name with a stand-in public address (8.8.8.8): allowed when names are given.
    allowAddress: (ip, port) => (ip === '127.0.0.1' || (ip === '8.8.8.8' && Object.keys(names).length > 0)) && ports.includes(port),
    allowName: (host) => host in names,
    lookup: (host, callback) => (host in names ? callback(null, [{ address: names[host], family: 4 }]) : callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))),
  };
}
