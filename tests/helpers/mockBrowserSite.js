import http from 'node:http';
import { makePdf } from './mockWebsite.js';

/**
 * A small library whose book pages build their download links with JavaScript, for the tests
 * of browser-based discovery. Three servers on this computer:
 *   - the library: a home page, two book pages (no PDF link in the HTML as sent: a script asks
 *     /api/books and writes the links; one page has a "Download all volumes" button with no
 *     link, which opens a popup to a download route that redirects to the file server);
 *   - a public file server (a CDN, reached by the name cdn.example in the tests' policy);
 *   - an internal service the pages try to reach (an iframe, an image, fetch, a WebSocket):
 *     it must never receive a request.
 * The pages also try the cloud metadata address and a private address, and send POST requests
 * (view counters), which the search never sends.
 */
export async function startBrowserSite() {
  const pdf = {
    one: await makePdf('Volume one'),
    two: await makePdf('Volume two (from the file server)'),
    three: await makePdf('Volume three (behind a redirect)'),
    seven: await makePdf('All volumes (from the download button)'),
    other: await makePdf('Another book'),
  };
  const tamilCdnName = 'நூல் இரண்டு.pdf';
  const tamilButtonName = 'தொகுதி 7.pdf';
  const hits = { site: new Map(), cdn: new Map(), internal: [] };
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const send = (req, res, status, type, body, extra = {}) => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...extra });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  // The internal service: counts every request (and every WebSocket upgrade) it receives.
  const internal = http.createServer((req, res) => {
    hits.internal.push(`${req.method} ${req.url}`);
    send(req, res, 200, 'text/plain', 'internal');
  });
  internal.on('upgrade', (req, socket) => {
    hits.internal.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  const internalPort = await listen(internal);

  const cdn = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    count(hits.cdn, `${req.method} ${p}`);
    if (p === `/books/${tamilCdnName}`) return send(req, res, 200, 'application/pdf', pdf.two);
    if (p === '/stream/7') return send(req, res, 200, 'application/pdf', pdf.seven, { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(tamilButtonName)}` });
    return send(req, res, 404, 'text/html', '<!DOCTYPE html><title>Not found</title>');
  });
  const cdnPort = await listen(cdn);
  const cdnBase = `http://cdn.example:${cdnPort}`;

  const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
  const bookPage = (title, { button }) => page(title, `
    <nav><a href="/">Home</a> <a href="/js/book">Book one</a> <a href="/js/other">Book two</a> <a href="/about">About</a></nav>
    <div id="list">Loading…</div>
    ${button ? '<button id="dl" type="button">Download all volumes</button>' : ''}
    <iframe src="http://127.0.0.1:${internalPort}/frame" title="internal"></iframe>
    <img src="http://127.0.0.1:${internalPort}/picture.png" alt="">
    <script src="/app.js"></script>`);
  const app = `
    (async () => {
      const shelf = location.pathname.split('/').pop();
      const list = await (await fetch('/api/books?shelf=' + shelf)).json();
      const box = document.getElementById('list');
      box.textContent = '';
      for (const b of list) {
        const a = document.createElement('a');
        a.href = b.url;
        a.textContent = b.label;
        box.appendChild(a);
        box.appendChild(document.createTextNode(' '));
      }
      fetch('http://127.0.0.1:${internalPort}/api/secret').catch(() => {});
      fetch('http://169.254.169.254/latest/meta-data/').catch(() => {});
      fetch('http://10.20.30.40/private').catch(() => {});
      try { new WebSocket('ws://127.0.0.1:${internalPort}/socket'); } catch (e) {}
      fetch('/api/count', { method: 'POST', body: 'view' }).catch(() => {});
    })();
    const button = document.getElementById('dl');
    if (button) button.addEventListener('click', () => window.open('/get?id=7', '_blank'));
  `;

  const site = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const key = url.pathname + url.search;
    count(hits.site, `${req.method} ${key}`);
    switch (url.pathname) {
      case '/': return send(req, res, 200, 'text/html; charset=utf-8', page('Browser library', '<a href="/js/book">Book one</a> <a href="/js/other">Book two</a> <a href="/about">About</a>'));
      case '/about': return send(req, res, 200, 'text/html; charset=utf-8', page('About', '<a href="/">Home</a>'));
      case '/js/book': return send(req, res, 200, 'text/html; charset=utf-8', bookPage('Book one', { button: true }));
      case '/js/other': return send(req, res, 200, 'text/html; charset=utf-8', bookPage('Book two', { button: false }));
      case '/app.js': return send(req, res, 200, 'text/javascript', app);
      case '/api/books': {
        const books = url.searchParams.get('shelf') === 'book' ? [
          { url: '/files/one.pdf', label: 'Download' },
          { url: `${cdnBase}/books/${encodeURIComponent(tamilCdnName)}`, label: 'Download' },
          { url: '/redir/three', label: 'Download volume 3' },
          { url: '/files/gone.pdf', label: 'Download' },
          { url: '/files/web-page.pdf', label: 'Download' },
        ] : [{ url: '/files/other.pdf', label: 'Download' }];
        return send(req, res, 200, 'application/json', JSON.stringify(books));
      }
      case '/api/count': return send(req, res, 204, 'text/plain', '');
      case '/get': return send(req, res, 302, 'text/plain', '', { Location: `${cdnBase}/stream/7` });
      case '/redir/three': return send(req, res, 301, 'text/plain', '', { Location: '/files/three.pdf' });
      case '/files/one.pdf': return send(req, res, 200, 'application/pdf', pdf.one);
      case '/files/three.pdf': return send(req, res, 200, 'application/pdf', pdf.three);
      case '/files/other.pdf': return send(req, res, 200, 'application/pdf', pdf.other);
      // Says it is a PDF when asked with HEAD, but delivers a web page: the download fails.
      case '/files/web-page.pdf': return req.method === 'HEAD'
        ? send(req, res, 200, 'application/pdf', Buffer.alloc(5000))
        : send(req, res, 200, 'text/html', '<!DOCTYPE html><html><body>Please log in</body></html>');
      default: return send(req, res, 404, 'text/html', '<!DOCTYPE html><title>Not found</title>');
    }
  });
  site.keepAliveTimeout = 30_000;
  const port = await listen(site);

  const servers = [site, cdn, internal];
  return {
    base: `http://127.0.0.1:${port}`,
    port, cdnPort, internalPort, cdnBase, pdf, hits, tamilCdnName, tamilButtonName,
    /** The policy names this site's public servers; the internal service is not among them. */
    ports: [port, cdnPort],
    names: { 'cdn.example': '127.0.0.1' },
    close: () => Promise.all(servers.map((s) => new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); }))),
  };
}
