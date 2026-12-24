import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from '../config.js';
import { readPage } from './html.js';
import { nameFromDisposition } from './names.js';
import { WebsiteError, checkUrl, fetchSafely, readBody } from './net.js';

/**
 * Reading web pages the way a browser shows them.
 *
 * Many library websites build their lists with JavaScript after the page has loaded: the HTML
 * the server sends may hold no links, or different ones (an internal address that the page's
 * script replaces with the public download address). A real browser engine (Chrome or Edge,
 * driven by Playwright) loads the page, runs its scripts, and the links are read from what it
 * shows. Download controls without a link are clicked, and every request the page makes is
 * looked at: a response that is a PDF becomes a candidate.
 *
 * The browser never touches the network itself:
 *   - its own name lookup is switched off (every host name resolves to nothing), so it cannot
 *     open a connection of its own;
 *   - every request it makes is intercepted and carried out by fetchSafely, with the same checks
 *     as every other request of this program (allowed addresses and ports, DNS checked when
 *     connecting, every redirect checked); internal and local addresses are refused and reported;
 *   - only GET and HEAD are sent: forms, analytics and other changes are never submitted;
 *   - WebSockets, service workers, browser downloads, pictures, fonts and media are blocked;
 *   - robots.txt and the pause between requests apply to pages and data requests. Scripts and
 *     style sheets are fetched as a visitor's browser fetches them (they are needed to show the
 *     page) and kept for the rest of the search.
 * PDFs are never loaded in the browser: their address is noted, and the file is checked and
 * downloaded later like any other.
 */

const STATIC = new Set(['script', 'stylesheet']);
const SKIPPED = new Set(['image', 'media', 'font', 'texttrack', 'manifest', 'eventsource', 'websocket', 'beacon', 'ping', 'cspviolationreport', 'prefetch', 'signedexchange']);
const PDF_TYPES = /application\/(x-)?pdf/i;
const FORWARD = ['accept', 'accept-language', 'referer', 'origin', 'cookie', 'range', 'x-requested-with', 'content-type'];
const DROP = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'alt-svc', 'strict-transport-security']);
const DOWNLOAD_CONTROL = 'download|\\bpdf\\b|பதிவிறக்க';
const MORE_CONTROL = '^\\s*(load more|show more|view more|more|next|next page|›|»|>|>>|→|அடுத்து|அடுத்த|மேலும்)\\s*$';

const PLACES = {
  win32: [
    path.join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA ?? 'C:/Users/Default/AppData/Local', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  ],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge'],
};

/** The browser to use: WEBSITE_BROWSER (a path, or "off"), else an installed Chrome, Edge or Chromium. */
export function findBrowser() {
  const asked = process.env.WEBSITE_BROWSER?.trim();
  if (asked && /^(off|none|no|false|0)$/i.test(asked)) return null;
  if (asked) return fs.existsSync(asked) ? asked : null;
  return (PLACES[process.platform] ?? PLACES.linux).find((p) => fs.existsSync(p)) ?? null;
}

const browserName = (file) => (/msedge|edge/i.test(file) ? 'Microsoft Edge' : /chromium/i.test(file) ? 'Chromium' : 'Google Chrome');

/** Do the cookies of the browser session belong with a request to this address? */
export function cookieHeader(cookies, input) {
  const url = new URL(input);
  const now = Date.now() / 1000;
  return cookies.filter((c) => {
    const domain = c.domain.replace(/^\./, '').toLowerCase();
    const host = url.hostname.toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) return false;
    if (!url.pathname.startsWith(c.path || '/')) return false;
    if (c.secure && url.protocol !== 'https:') return false;
    return c.expires === -1 || c.expires === undefined || c.expires > now;
  }).map((c) => `${c.name}=${c.value}`).join('; ');
}

/**
 * Start a browser for one search. Resolves with null when no browser is installed or it
 * cannot start (the search then reads pages without JavaScript, and says so).
 * The renderer: { name, render(url, options), cookies(), close() }.
 */
export async function createRenderer({ policy, agents, signal, robots, pacer, executablePath = findBrowser() } = {}) {
  if (!executablePath) return null;
  let chromium;
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright-core'));
  } catch {
    return null;
  }
  let browser;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: 30_000,
      args: [
        '--host-resolver-rules=MAP * ~NOTFOUND', // the browser itself can resolve no name: nothing leaves without our checks
        '--dns-prefetch-disable', '--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--disable-default-apps', '--disable-extensions', '--disable-domain-reliability', '--no-first-run', '--no-pings',
        '--disable-features=DnsOverHttps,MediaRouter,OptimizationHints,Translate,AutofillServerCommunication,InterestFeedContentSuggestions',
      ],
    });
  } catch {
    return null;
  }
  const context = await browser.newContext({
    serviceWorkers: 'block', acceptDownloads: false, javaScriptEnabled: true, viewport: { width: 1366, height: 900 },
    locale: 'en-IN',
  });
  const owners = new Map(); // page → the render it belongs to (a popup belongs to its opener's)
  let clicker = null; // the render whose controls are being clicked now
  let clickTurn = Promise.resolve(); // one render clicks at a time
  const cache = new Map(); // scripts and style sheets, by address
  let cached = 0;
  let inFlight = 0;
  const waiting = [];
  const slot = async () => {
    if (inFlight < 6) {
      inFlight += 1;
      return;
    }
    await new Promise((resolve) => waiting.push(resolve));
    inFlight += 1;
  };
  const release = () => {
    inFlight -= 1;
    waiting.shift()?.();
  };

  context.on('page', async (popup) => {
    if (owners.has(popup)) return; // already registered by its first request
    const opener = await popup.opener().catch(() => null);
    const owner = opener && owners.get(opener);
    if (owners.has(popup)) return;
    if (!owner) {
      // A page opened by the search itself is registered by render(); any other page (a popup
      // that hides its opener) is closed, and what it asked for was never sent (see ownerOf).
      setTimeout(() => {
        if (!owners.has(popup)) popup.close().catch(() => {});
      }, 1500);
      return;
    }
    owners.set(popup, owner);
    owner.popups.push(popup);
  });
  // No WebSocket is ever connected: the route below answers none of them.
  await context.routeWebSocket(/.*/, (ws) => ws.close({ code: 1008, reason: 'Not used by the PDF search' }));
  await context.route('**/*', (route) => handle(route).catch((err) => { if (process.env.CICT_BROWSER_DEBUG) console.error('route', route.request().url(), err); return route.abort('failed').catch(() => {}); }));

  const ownerOf = async (request) => {
    let page = null;
    try {
      page = request.frame().page();
    } catch {
      // No page yet: the first request of a popup that a click is opening. Clicks are made by one
      // render at a time, so it belongs to that render; anything else (a worker) is not sent.
      return request.isNavigationRequest() ? clicker : null;
    }
    if (owners.get(page)) return owners.get(page);
    // A popup asks for its first page before it is announced: it belongs to its opener's render.
    const opener = await page.opener().catch(() => null);
    const owner = opener && owners.get(opener);
    if (owner && !owners.has(page)) {
      owners.set(page, owner);
      owner.popups.push(page);
    }
    return owners.get(page) ?? null;
  };

  const isPdfAddress = (url) => {
    let p = url.pathname;
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep it encoded
    }
    return /\.pdf$/i.test(p) || [...url.searchParams.values()].some((v) => /\.pdf$/i.test(v));
  };

  /** Fetch with every check of this program, for the browser. */
  const fetchFor = async (owner, request, url, { paced }) => {
    if (paced) {
      const rules = await robots.get(url.origin);
      if (!rules.isAllowed(url)) {
        owner.robotsSkipped += 1;
        throw new WebsiteError('ROBOTS', 'robots.txt does not allow this address');
      }
      if (rules.delay) pacer.setDelay(url.host, rules.delay);
      await pacer.wait(url.host, signal);
    }
    const sent = await request.allHeaders().catch(() => ({}));
    const headers = {};
    for (const key of FORWARD) if (sent[key]) headers[key] = sent[key];
    return fetchSafely(url, { method: request.method(), headers, policy, agents, signal });
  };

  const fulfillFrom = async (route, res, body) => {
    const headers = {};
    for (const [key, value] of Object.entries(res.headers)) {
      if (DROP.has(key)) continue;
      headers[key] = Array.isArray(value) ? value.join('\n') : String(value);
    }
    await route.fulfill({ status: res.status, headers, body });
  };

  async function handle(route) {
    const request = route.request();
    let url;
    try {
      url = new URL(request.url());
    } catch {
      return route.abort('blockedbyclient');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return route.abort('blockedbyclient');
    const owner = await ownerOf(request);
    if (!owner) return route.abort('blockedbyclient');
    const type = request.resourceType();
    const navigation = request.isNavigationRequest();
    let frame = null;
    try {
      frame = request.frame();
    } catch {
      // the first page of a popup: it has no frame yet
    }
    const mainFrame = navigation && (!frame || frame === frame.page().mainFrame());

    // The page itself: the HTML already read (and checked) by the search is shown, not asked for again.
    if (mainFrame && frame && frame.page() === owner.page && !owner.served) {
      owner.served = true;
      return route.fulfill({ status: 200, contentType: owner.contentType || 'text/html; charset=utf-8', body: owner.html });
    }
    if (SKIPPED.has(type)) return route.abort('blockedbyclient');
    if (!['GET', 'HEAD'].includes(request.method())) {
      owner.notSent += 1;
      return route.abort('blockedbyclient');
    }
    // A PDF address: noted, never loaded in the browser (an internal one is never contacted).
    if (isPdfAddress(url)) {
      owner.capture(url.href, navigation ? 'click' : 'request');
      return route.abort('blockedbyclient');
    }
    try {
      checkUrl(url, policy);
    } catch (err) {
      owner.block(url, err.message);
      return route.abort('blockedbyclient');
    }
    // Leaving the page (a click that opens another page, or a popup): only looked at to see
    // whether it delivers a PDF; the page stays where it is.
    if (STATIC.has(type) && cache.has(url.href)) {
      const hit = cache.get(url.href);
      return route.fulfill({ status: 200, headers: hit.headers, body: hit.body });
    }
    owner.inFlight += 1;
    try {
      return await fetchAndAnswer(route, owner, request, url, type, mainFrame);
    } finally {
      owner.inFlight -= 1;
    }
  }

  async function fetchAndAnswer(route, owner, request, url, type, leaving) {
    await slot();
    let res;
    try {
      res = await fetchFor(owner, request, url, { paced: !STATIC.has(type) });
    } catch (err) {
      release();
      if (err.code === 'BLOCKED_URL' || err.code === 'BLOCKED_REDIRECT') owner.block(url, err.message);
      return route.abort('blockedbyclient');
    }
    try {
      const contentType = String(res.headers['content-type'] ?? '');
      const named = nameFromDisposition(res.headers['content-disposition'])?.toLowerCase().endsWith('.pdf');
      if (PDF_TYPES.test(contentType) || named) {
        res.raw.destroy();
        owner.capture(url.href, leaving ? 'click' : 'response');
        return route.abort('blockedbyclient');
      }
      const limit = type === 'document' ? config.website.maxHtmlBytes : 25 * 1024 * 1024;
      const body = await readBody(res.body, limit);
      if (body.subarray(0, 1024).includes('%PDF-')) {
        owner.capture(url.href, leaving ? 'click' : 'response');
        return route.abort('blockedbyclient');
      }
      if (leaving) {
        if (/html/i.test(contentType)) owner.navigations.push(url.href);
        return route.abort('blockedbyclient');
      }
      if (STATIC.has(type) && res.status === 200 && cached + body.length < 80 * 1024 * 1024) {
        const headers = {};
        for (const [key, value] of Object.entries(res.headers)) if (!DROP.has(key) && key !== 'set-cookie') headers[key] = Array.isArray(value) ? value.join('\n') : String(value);
        cache.set(url.href, { headers, body });
        cached += body.length;
      }
      return fulfillFrom(route, res, body);
    } catch {
      res.raw.destroy();
      return route.abort('failed');
    } finally {
      release();
    }
  }

  /** Wait until the page is quiet (or a short time has passed). */
  const settle = (page, ms) => page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});

  /** Mark the visible controls whose label matches, which are not ordinary links and not part of a form. */
  const markControls = (page, pattern, max, mark) => page.evaluate(({ pattern: source, max: most, mark: attr }) => {
    const re = new RegExp(source, 'i');
    const found = [];
    for (const el of document.querySelectorAll('a, button, [role="button"], input[type="button"]')) {
      if (found.length >= most) break;
      if (el.hasAttribute(attr) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const label = `${el.innerText || el.value || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim();
      if (!re.test(label) && !re.test((el.innerText || el.value || '').trim())) continue;
      if (el.tagName === 'A') {
        const href = (el.getAttribute('href') || '').trim();
        if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) continue; // a real link is read as a link
      }
      if (el.closest('form')) continue; // forms are never submitted
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      el.setAttribute(attr, String(found.length));
      found.push(label.slice(0, 200));
    }
    return found;
  }, { pattern, max, mark });

  return {
    name: browserName(executablePath),

    /**
     * Show one page and read it. `html` is the page the search has already read.
     * Resolves with { title, links, pdfStrings, nofollow, captured: [{ url, how, text }], blocked: [{ url, reason }],
     * navigations, robotsSkipped, notSent, clicks }.
     */
    async render(url, { html, contentType, expand = false, maxClicks = 20, timeoutMs = 45_000 } = {}) {
      if (signal?.aborted) throw new WebsiteError('CANCELLED', 'Cancelled.');
      const page = await context.newPage();
      const owner = {
        page, html, contentType, served: false, popups: [], navigations: [], robotsSkipped: 0, notSent: 0, inFlight: 0,
        captured: new Map(), blocked: new Map(), clickText: '',
        capture(address, how) {
          if (!this.captured.has(address)) this.captured.set(address, { url: address, how, text: how === 'click' ? this.clickText : '' });
        },
        block(address, reason) {
          if (!this.blocked.has(address.href)) this.blocked.set(address.href, { url: address.href, reason });
        },
      };
      owners.set(page, owner);
      const snapshots = [];
      let clicks = 0;
      const deadline = Date.now() + timeoutMs;
      const left = () => Math.max(1000, deadline - Date.now());
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(30_000, left()) });
        await settle(page, Math.min(10_000, left()));
        // Lists that load as one scrolls.
        for (let i = 0; i < 3 && Date.now() < deadline; i += 1) {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
          await settle(page, 1500);
        }
        snapshots.push(await page.content());
        // Continuation of the same list without a link of its own ("Load more", a "Next" button).
        for (let round = 0; expand && round < 10 && Date.now() < deadline; round += 1) {
          const more = await markControls(page, MORE_CONTROL, 1, `data-cict-more-${round}`);
          if (!more.length) break;
          await page.locator(`[data-cict-more-${round}="0"]`).click({ timeout: 3000, noWaitAfter: true }).catch(() => {});
          clicks += 1;
          await settle(page, Math.min(5000, left()));
          snapshots.push(await page.content());
        }
        // Download controls that have no link to read: clicked, and what they ask for is noted.
        const controls = Date.now() < deadline ? await markControls(page, DOWNLOAD_CONTROL, maxClicks, 'data-cict-click') : [];
        if (controls.length) {
          let done;
          const previous = clickTurn;
          clickTurn = new Promise((resolve) => { done = resolve; });
          await previous;
          clicker = owner;
          try {
            for (let i = 0; i < controls.length && Date.now() < deadline; i += 1) {
              owner.clickText = controls[i];
              await page.locator(`[data-cict-click="${i}"]`).click({ timeout: 3000, noWaitAfter: true }).catch(() => {});
              clicks += 1;
              await settle(page, Math.min(3000, left()));
              await new Promise((resolve) => setTimeout(resolve, 300)); // a popup opened by the click asks for its page
              await page.keyboard.press('Escape').catch(() => {}); // close a dialog the click opened
            }
          } finally {
            clicker = null;
            done();
          }
          // What the clicks asked for may still be on its way (the website is asked politely, one request at a time).
          while (owner.inFlight > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (controls.length) snapshots.push(await page.content());
        const title = await page.title().catch(() => '');
        const read = snapshots.map((s) => readPage(s));
        const seen = new Set();
        const links = [];
        for (const r of read) {
          for (const link of r.links) {
            const key = `${link.tag}|${link.href}|${link.rel}`;
            if (seen.has(key)) continue;
            seen.add(key);
            links.push(link);
          }
        }
        return {
          title: title.replace(/\s+/g, ' ').trim(),
          links,
          pdfStrings: [...new Set(read.flatMap((r) => r.pdfStrings))],
          nofollow: read.some((r) => r.nofollow),
          base: read[0]?.base ?? null,
          captured: [...owner.captured.values()],
          blocked: [...owner.blocked.values()],
          navigations: owner.navigations,
          robotsSkipped: owner.robotsSkipped,
          notSent: owner.notSent,
          clicks,
        };
      } finally {
        for (const popup of owner.popups) {
          owners.delete(popup);
          await popup.close().catch(() => {});
        }
        owners.delete(page);
        await page.close().catch(() => {});
      }
    },

    /** The cookies of the browser session (set by the websites' public pages). */
    cookies: () => context.cookies().catch(() => []),

    async close() {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}
