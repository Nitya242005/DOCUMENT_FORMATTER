import { config } from '../config.js';
import { decodeHtml, readPage } from './html.js';
import { nameFromDisposition, nameFromUrl } from './names.js';
import { WebsiteError, createPacer, fetchSafely, isInternalHost, readBody, readStart, retryAfter } from './net.js';
import { createRobots } from './robots.js';

/**
 * Finding the PDFs of a website.
 *
 * Starting from the given page, web pages of the same website are read one after the other
 * (a few at a time, with a pause between requests), and their links are sorted:
 *   - PDF links: addresses ending in .pdf, links marked as PDF, and download routes that
 *     turn out to deliver a PDF when they are opened;
 *   - pages to read next: links on the same website. Next/previous pages of a list come
 *     first and do not count as a level deeper; then links below the start address and links
 *     that look like books, categories or downloads; other pages last.
 * Other websites are never crawled; a PDF linked there is listed and marked.
 * Limits: pages, depth, number of PDFs and time; robots.txt is followed.
 *
 * How much is searched follows the address given: the home page of a website (its root, or
 * index.html and the like) searches the whole website as above; the address of one page
 * searches that page alone: its PDF links, its own next/previous list pages, and links on it
 * that look like downloads (opened only to see whether they deliver a PDF, never read as pages).
 *
 * With a renderer (browser.js), every page is also shown in a browser, as a visitor sees it:
 * its links are then read from the page as shown (scripts often write or replace them), and the
 * PDFs that the page or its download buttons ask for are listed too.
 *
 * A public page sometimes links its files to an internal server address (a private IP or a
 * local name) that only works inside the publisher's own network. Such an address is never
 * contacted: the same path is tried on the website the page belongs to, and the file is listed
 * as a PDF only if the website delivers one there; otherwise its status is 'internal'. The link
 * as written is kept with the file (linkedAs).
 * Finally the PDF links that were not opened yet are checked with a HEAD request (or the first
 * kilobyte), to see that they are PDFs and how large they are.
 */

const ASSET = /\.(jpe?g|png|gif|webp|svg|ico|bmp|tiff?|avif|css|js|mjs|json|xml|rss|atom|woff2?|ttf|otf|eot|mp[34]|m4a|wav|ogg|oga|webm|avi|mov|wmv|flv|mkv|zip|rar|7z|gz|tgz|bz2|xz|tar|exe|msi|dmg|apk|bin|iso|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|mobi|djvu|txt|csv|ics|vcf)$/i;
const PDF_TYPES = /application\/(x-)?pdf/i;
const PAGINATION_TEXT = /^(next|more|older|newer|previous|prev|load more|show more|›|»|>|>>|→|‹|«|<|<<|←|\d{1,5}|அடுத்த|அடுத்து|முந்தைய|மேலும்)$/i;
const PAGINATION_URL = /([?&](page|p|pg|paged|start|offset|pagenum|page_no)=\d+)|(\/page\/\d+\/?$)/i;
const DOWNLOADISH = /download|\bpdf\b|[?&](file|pdf|doc)=|பதிவிறக்க/i;
const BOOKISH = /book|library|catalog|categor|collection|archive|manuscript|title|author|subject|download|pdf|ebook|e-book|journal|volume|issue|periodical|rare|digital|reader|view|item|record|detail|நூல்|புத்தக|சுவடி|இதழ்/i;

const siteOf = (host) => host.toLowerCase().replace(/^www\./, '');

/** The whole website, or one page of it: from the address given. */
export const scopeOf = (url) => (/^\/((index|default|home)\.(html?|php|aspx?|jsp))?$/i.test(url.pathname) && !url.search ? 'site' : 'page');

/** A link to an internal server, on a page of another (public) address: the same path on the page's own website. */
export function throughWebsite(target, page) {
  if (!isInternalHost(target.hostname) || target.origin === page.origin) return null;
  return canonical(target.pathname + target.search, page.origin);
}

/** One form for every address of the same resource: no fragment, no tracking parameters, default port dropped. */
export function canonical(input, base) {
  let url;
  try {
    url = new URL(input, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|mc_eid|mc_cid|_ga)$/i.test(key)) url.searchParams.delete(key);
  return url;
}

/** Is this link a PDF by its address or markup alone? */
export function looksLikePdf(url, link = {}) {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the encoded path
  }
  if (/\.pdf$/i.test(path) || /\.pdf\//i.test(path)) return true;
  if (PDF_TYPES.test(link.type ?? '')) return true;
  for (const value of url.searchParams.values()) if (/\.pdf$/i.test(value)) return true;
  return false;
}

export const isPagination = (url, link) => /\b(next|prev)\b/.test(link.rel ?? '') || PAGINATION_TEXT.test(link.text ?? '') || PAGINATION_URL.test(url.pathname + url.search);

/**
 * Search a website. `onProgress(state)` is called as pages are read; `state` is
 * { phase, pagesCrawled, pagesQueued, pdfLinks, checked, errors }.
 * Resolves with { pages, candidates, errors, limits, robots }.
 */
export async function discover(startInput, { policy, agents, signal, onProgress = () => {}, limits = {}, robots: sharedRobots, pacer: sharedPacer, scope: askedScope, renderer = null } = {}) {
  const max = { pages: config.website.maxPages, depth: config.website.maxDepth, pdfs: config.website.maxPdfs, time: config.website.maxCrawlMs, ...limits };
  const started = Date.now();
  const pacer = sharedPacer ?? createPacer();
  const robots = sharedRobots ?? createRobots({ policy, agents });
  const start = canonical(startInput);
  if (!start) throw new WebsiteError('INVALID_URL', 'This is not a valid web address.');
  const site = siteOf(start.hostname);
  const fixedScope = askedScope === 'site' || askedScope === 'page';
  let scope = fixedScope ? askedScope : scopeOf(start);
  let pagePath = start.pathname; // the page searched in "page" scope, after any redirect
  const onPage = (url) => {
    const own = pagePath.replace(/\/$/, '');
    return url.pathname === pagePath || url.pathname.replace(/\/$/, '') === own || url.pathname.startsWith(`${own}/page/`);
  };
  const startDir = start.pathname.replace(/[^/]*$/, '');
  const sameSite = (url) => siteOf(url.hostname) === site;

  const rules = await robots.get(start.origin);
  if (rules.unreachable) throw new WebsiteError('UNREACHABLE', `The website could not be reached: ${rules.reason}`);
  if (rules.state === 'unreadable') throw new WebsiteError('ROBOTS', `The website does not allow automated access right now: ${rules.reason}. Nothing was downloaded.`);
  if (!rules.isAllowed(start)) throw new WebsiteError('ROBOTS', 'The robots.txt file of this website does not allow automated programs to visit this address, so it is not searched.');
  if (rules.delay) pacer.setDelay(start.host, rules.delay);

  const state = { phase: 'crawling', scope, pagesCrawled: 0, pagesQueued: 1, pdfLinks: 0, checked: 0, errors: 0, stoppedBy: null, robotsDelay: rules.delay, internalLinks: 0,
    browser: renderer?.name ?? null, pagesRendered: 0, renderFailed: 0, clicks: 0, requestsBlocked: 0, requestsNotSent: 0 };
  const blockedRequests = []; // what pages asked the browser for that is never contacted (internal addresses and the like)
  const visited = new Set([start.href]);
  const queues = [[], [], [], []]; // by priority: 0 first
  queues[0].push({ url: start, depth: 0, from: null });
  const candidates = new Map(); // canonical address → candidate
  const pages = [];
  const errors = [];
  let skippedByRobots = 0;

  const addCandidate = (url, info) => {
    const key = url.href;
    if (candidates.has(key)) {
      candidates.get(key).links += 1;
      return candidates.get(key);
    }
    if (candidates.size >= max.pdfs) {
      state.stoppedBy ??= 'pdfs';
      return null;
    }
    const candidate = {
      url: key, linkedAs: info.linkedAs ?? null, foundOn: info.foundOn ?? null, foundOnTitle: info.foundOnTitle ?? '', linkText: (info.text ?? '').slice(0, 200),
      external: !sameSite(url), checked: false, isPdf: null, size: null, contentType: null, fileName: null, finalUrl: null, status: 'found', reason: null, links: 1,
    };
    candidates.set(key, candidate);
    state.pdfLinks = candidates.size;
    if (candidate.linkedAs) state.internalLinks += 1;
    return candidate;
  };
  /** A PDF link found on a page; one to an internal server is asked of the page's own website. */
  const addPdfLink = (target, info, pageUrl) => {
    const viaWebsite = throughWebsite(target, pageUrl);
    return viaWebsite ? addCandidate(viaWebsite, { ...info, linkedAs: target.href }) : addCandidate(target, info);
  };

  const enqueue = (url, depth, from, link, { probeOnly = false } = {}) => {
    if (visited.has(url.href)) return;
    const paging = isPagination(url, link);
    const nextDepth = paging ? depth : depth + 1;
    if (nextDepth > max.depth) return;
    visited.add(url.href);
    const below = url.pathname.startsWith(startDir);
    const bookish = BOOKISH.test(url.pathname + url.search) || BOOKISH.test(link.text ?? '');
    const priority = paging && below ? 0 : (below ? 0 : 2) + (bookish ? 0 : 1);
    queues[Math.min(3, priority)].push({ url, depth: nextDepth, from, probeOnly });
    state.pagesQueued += 1;
  };

  const take = () => queues.find((q) => q.length)?.shift();
  let requests = 0; // every page asked for counts, also those that fail
  const outOfBudget = () => {
    if (signal?.aborted) return true;
    if (candidates.size >= max.pdfs) state.stoppedBy ??= 'pdfs';
    else if (requests >= max.pages) state.stoppedBy ??= 'pages';
    else if (Date.now() - started > max.time) state.stoppedBy ??= 'time';
    return Boolean(state.stoppedBy);
  };

  /** Read one page; a page that turns out to be a PDF becomes a candidate. */
  const visit = async ({ url, depth, from, probeOnly }) => {
    const host = url.host;
    const allowed = await robots.get(url.origin);
    if (!allowed.isAllowed(url)) {
      skippedByRobots += 1;
      return;
    }
    await pacer.wait(host, signal);
    let res;
    try {
      res = await fetchSafely(url, {
        policy, agents, signal,
        headers: { Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5' },
        // A redirect to another website is not followed for pages.
        allowRedirect: (next) => sameSite(next) && allowed.isAllowed(next),
      });
    } catch (err) {
      if (err.code === 'CANCELLED') throw err;
      errors.push({ url: url.href, message: err.message });
      state.errors = errors.length;
      return;
    }
    const finalUrl = new URL(res.url);
    if (finalUrl.href !== url.href) visited.add(finalUrl.href);
    if (!from) {
      pagePath = finalUrl.pathname; // the start page, or where it moved to
      if (!fixedScope && sameSite(finalUrl) && scopeOf(finalUrl) === 'site' && scope === 'page') {
        scope = 'site'; // the address given leads to the home page: the whole website is searched
        state.scope = scope;
      }
    }
    const type = String(res.headers['content-type'] ?? '');
    if (res.status === 429 || res.status === 503) {
      pacer.pause(host, retryAfter(res.headers)); // the website asks to wait
    }
    if (res.status < 200 || res.status >= 300) {
      res.raw.resume();
      errors.push({ url: url.href, message: `The page answered with status ${res.status}.` });
      state.errors = errors.length;
      return;
    }
    // A download route without .pdf in its address: the answer shows what it is.
    const looksPdf = PDF_TYPES.test(type) || /octet-stream|force-download|binary/i.test(type) || nameFromDisposition(res.headers['content-disposition'])?.toLowerCase().endsWith('.pdf');
    if (looksPdf) {
      const first = await readStart(res.body, 1024);
      if (first.includes('%PDF-')) {
        const candidate = addCandidate(canonical(url), { foundOn: from?.url ?? null, foundOnTitle: from?.title ?? '', text: from?.text });
        if (candidate) Object.assign(candidate, describeResponse(res, finalUrl), { checked: true, isPdf: true, status: 'ready' });
      }
      return;
    }
    if ((!/html|xml/i.test(type) && type) || probeOnly) {
      res.raw.resume(); // a link opened only to see whether it is a PDF: a page is not read
      return;
    }
    let html;
    try {
      html = decodeHtml(await readBody(res.body, config.website.maxHtmlBytes), type);
    } catch (err) {
      errors.push({ url: url.href, message: err.message });
      state.errors = errors.length;
      return;
    }
    if (!/<(html|body|a|head|!doctype)/i.test(html.slice(0, 5000)) && !/<a\s/i.test(html)) return;
    let page = readPage(html);
    state.pagesCrawled += 1;
    // The page as a visitor sees it: shown in the browser, with its scripts run. Its links then
    // replace those of the HTML as sent (scripts often replace them, e.g. internal addresses by public ones).
    let shown = null;
    if (renderer) {
      try {
        shown = await renderer.render(finalUrl.href, { html, contentType: type, expand: scope === 'page' });
      } catch (err) {
        if (err.code === 'CANCELLED' || signal?.aborted) throw new WebsiteError('CANCELLED', 'Cancelled.');
        state.renderFailed += 1;
        errors.push({ url: finalUrl.href, message: `The page could not be shown in the browser (${String(err.message).split('\n')[0]}); its links were read from the HTML as sent.` });
        state.errors = errors.length;
      }
    }
    if (shown) {
      state.pagesRendered += 1;
      state.clicks += shown.clicks;
      state.requestsNotSent += shown.notSent;
      skippedByRobots += shown.robotsSkipped;
      for (const b of shown.blocked) {
        state.requestsBlocked += 1;
        if (blockedRequests.length < 50) blockedRequests.push({ ...b, page: finalUrl.href });
      }
      const links = [...shown.links];
      // Pages a click opened (in site scope they are read like links).
      if (scope === 'site') for (const href of shown.navigations) links.push({ href, text: '', tag: 'a', rel: '' });
      page = { ...page, title: shown.title || page.title, links, pdfStrings: shown.pdfStrings, nofollow: shown.nofollow || page.nofollow, base: shown.base ?? page.base };
    }
    const base = canonical(page.base ?? '', finalUrl) ?? finalUrl;
    const record = { url: finalUrl.href, title: page.title, depth };
    pages.push(record);
    const links = page.links.filter((l) => !/(^|\s)nofollow(\s|$)/.test(l.rel) || /\.pdf/i.test(l.href));
    if (page.refresh) links.push({ href: page.refresh, text: '', tag: 'meta', rel: '' });
    for (const link of links) {
      if (/^(javascript|mailto|tel|data|ftp|file):/i.test(link.href)) continue;
      const target = canonical(link.href, base);
      if (!target) continue;
      if (link.tag === 'link' && !/\b(next|prev|alternate)\b/.test(link.rel)) continue;
      if (looksLikePdf(target, link)) {
        addPdfLink(target, { foundOn: record.url, foundOnTitle: page.title, text: link.text || link.title }, finalUrl);
        continue;
      }
      if (page.nofollow || !sameSite(target) || ASSET.test(target.pathname)) continue;
      const from2 = { ...record, text: link.text || link.title };
      if (scope === 'site') enqueue(target, depth, from2, link);
      else if (link.tag === 'meta' && depth === 0 && !from) enqueue(target, depth, from, link); // the page moved
      else if (isPagination(target, link) && onPage(target)) enqueue(target, depth, from2, link);
      else if (link.download || DOWNLOADISH.test(target.pathname + target.search) || DOWNLOADISH.test(link.text || link.title || '')) {
        enqueue(target, depth, from2, link, { probeOnly: true });
      }
    }
    for (const text of page.pdfStrings) {
      const target = canonical(text, base);
      if (target && looksLikePdf(target)) addPdfLink(target, { foundOn: record.url, foundOnTitle: page.title, text: '' }, finalUrl);
    }
    // What the page asked for when it was shown or a control was clicked, and that is a PDF.
    for (const hit of shown?.captured ?? []) {
      const target = canonical(hit.url, finalUrl);
      if (target) addPdfLink(target, { foundOn: record.url, foundOnTitle: page.title, text: hit.text || (hit.how === 'click' ? 'Download' : '') }, finalUrl);
    }
    onProgress({ ...state });
  };

  // --- 1. Read pages, a few at a time -----------------------------------------------------
  let active = 0;
  await new Promise((resolve, reject) => {
    let failed = false;
    const pump = () => {
      if (failed) return;
      while (active < config.website.crawlConcurrency && !outOfBudget()) {
        const next = take();
        if (!next) break;
        active += 1;
        requests += 1;
        visit(next).catch((err) => {
          if (err.code === 'CANCELLED') {
            failed = true;
            reject(err);
          } else {
            errors.push({ url: next.url.href, message: err.message });
          }
        }).finally(() => {
          active -= 1;
          pump();
        });
      }
      if (active === 0 && !failed) resolve();
    };
    pump();
  });
  if (signal?.aborted) throw new WebsiteError('CANCELLED', 'Cancelled.');

  // --- 2. Check the PDF links that were not opened yet --------------------------------------
  state.phase = 'checking';
  onProgress({ ...state });
  const unchecked = [...candidates.values()].filter((c) => !c.checked);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(config.website.crawlConcurrency, unchecked.length) }, async () => {
    while (next < unchecked.length) {
      if (signal?.aborted) throw new WebsiteError('CANCELLED', 'Cancelled.');
      const candidate = unchecked[next];
      next += 1;
      await probe(candidate, { policy, agents, signal, robots, pacer });
      state.checked += 1;
      if (state.checked % 5 === 0) onProgress({ ...state });
    }
  }));

  // A file linked to an internal server address: the same path was asked of the public website.
  // If the website did not deliver it there, it is reported as needing the publisher's own
  // network, and not offered for download.
  for (const candidate of candidates.values()) {
    if (!candidate.linkedAs || candidate.status === 'ready') continue;
    const internal = new URL(candidate.linkedAs);
    const answer = candidate.reason ? candidate.reason.replace(/^Could not be checked now:?\s*/i, '').replace(/; it is (tried again|checked) when it is downloaded$/, '') : candidate.status;
    candidate.status = 'internal';
    candidate.reason = `The page links this file to the internal server address ${internal.host}, which only works inside the publisher's own network; the same path on the public website ${new URL(candidate.url).host} did not deliver it (${answer}). It could not be downloaded from outside that network.`;
  }

  // The same document behind two addresses (redirects to one file): listed once.
  const byFinal = new Map();
  const direct = (c) => (c.finalUrl ?? c.url) === c.url; // the address that needs no redirect is the one kept
  for (const candidate of [...candidates.values()].sort((a, b) => direct(b) - direct(a))) {
    const key = candidate.finalUrl ?? candidate.url;
    if (byFinal.has(key) && candidate.status === 'ready') {
      candidate.status = 'duplicate';
      candidate.reason = 'The same file as another link';
      candidate.duplicateOf = byFinal.get(key).url;
    } else if (candidate.status === 'ready' || !byFinal.has(key)) byFinal.set(key, candidate);
  }
  state.phase = 'done';
  onProgress({ ...state });
  return { pages, candidates: [...candidates.values()], errors, state, skippedByRobots, robotsDelay: rules.delay, blockedRequests };
}

function describeResponse(res, finalUrl) {
  const length = Number(res.headers['content-length']);
  return {
    finalUrl: finalUrl.href,
    contentType: String(res.headers['content-type'] ?? '') || null,
    size: res.encoded ? null : Number.isFinite(length) && length > 0 ? length : null,
    fileName: nameFromDisposition(res.headers['content-disposition']) ?? nameFromUrl(finalUrl.href),
  };
}

/** Is a PDF link really a PDF, and how large is it? HEAD first; if that says nothing certain, the first kilobyte. */
async function probe(candidate, { policy, agents, signal, robots, pacer }) {
  const url = new URL(candidate.url);
  try {
    const rules = await robots.get(url.origin);
    if (!rules.isAllowed(url)) {
      Object.assign(candidate, { checked: true, status: 'blocked', reason: rules.state === 'unreadable' ? `Not checked: ${rules.reason}` : 'robots.txt does not allow downloading this file' });
      return;
    }
    if (rules.delay) pacer.setDelay(url.host, rules.delay);
    await pacer.wait(url.host, signal);
    let res = await fetchSafely(url, { method: 'HEAD', policy, agents, signal, compressed: false, allowRedirect: (next) => rules.isAllowed(next) || new URL(next).origin !== url.origin });
    res.raw.resume();
    const type = String(res.headers['content-type'] ?? '');
    if (res.status >= 200 && res.status < 300 && PDF_TYPES.test(type)) {
      Object.assign(candidate, describeResponse(res, new URL(res.url)), { checked: true, isPdf: true, status: 'ready' });
      return;
    }
    // HEAD refused, or no clear answer: look at the first kilobyte.
    await pacer.wait(url.host, signal);
    res = await fetchSafely(url, { policy, agents, signal, compressed: false, headers: { Range: 'bytes=0-1023' } });
    const first = res.status >= 200 && res.status < 300 ? await readStart(res.body, 1024) : (res.raw.resume(), null);
    const info = describeResponse(res, new URL(res.url));
    if (res.status === 206) {
      const total = /\/(\d+)\s*$/.exec(String(res.headers['content-range'] ?? ''))?.[1];
      info.size = total ? Number(total) : null;
    }
    const temporary = res.status === 408 || res.status === 429 || res.status >= 500;
    if (res.status === 429 || res.status === 503) pacer.pause(url.host, retryAfter(res.headers));
    if (!first && temporary) Object.assign(candidate, info, { checked: true, isPdf: null, status: 'unverified', reason: res.status >= 500
      ? `Could not be checked now: the website's own server answered with an error (status ${res.status}); it is tried again when it is downloaded`
      : `Could not be checked now (status ${res.status}); it is checked when it is downloaded` });
    else if (!first) Object.assign(candidate, info, { checked: true, isPdf: false, status: 'unreachable', reason: `The link answered with status ${res.status}` });
    else if (first.includes('%PDF-')) Object.assign(candidate, info, { checked: true, isPdf: true, status: 'ready' });
    else if (/<(!doctype|html|head|body)/i.test(first.toString('latin1'))) Object.assign(candidate, info, { checked: true, isPdf: false, status: 'not-pdf', reason: 'The link opens a web page, not a PDF' });
    else Object.assign(candidate, info, { checked: true, isPdf: false, status: 'not-pdf', reason: 'The link does not deliver a PDF file' });
  } catch (err) {
    if (err.code === 'CANCELLED') throw err;
    const status = err.code === 'BLOCKED_URL' || err.code === 'BLOCKED_REDIRECT' ? 'blocked'
      : ['REDIRECT_LOOP', 'TOO_MANY_REDIRECTS', 'BAD_REDIRECT', 'DNS_FAILED'].includes(err.code) ? 'unreachable' : 'unverified';
    Object.assign(candidate, { checked: true, status, reason: status === 'unverified' ? `Could not be checked now (${err.message}); it is checked when it is downloaded` : err.message });
  }
}
