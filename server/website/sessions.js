import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { AppError, conflict, notFound } from '../utils/errors.js';
import { discover } from './discover.js';
import { downloadPdf } from './download.js';
import { createNamer, safePart, safePdfName } from './names.js';
import { cookieHeader, createRenderer } from './browser.js';
import { WebsiteError, createAgents, createPacer, defaultPolicy } from './net.js';
import { createRobots } from './robots.js';
import { verifyZip, writeZip } from './zip.js';

/**
 * Phase 8: one "website session" per search. It holds what was found, the downloads and the
 * ZIP, all in its own temporary folder, and is deleted after inactivity, on reset, or when the
 * server stops. This workflow never touches the formatting pipeline: the PDFs are not
 * enhanced, watermarked or compressed.
 */

const sessions = new Map();
let policy = defaultPolicy;

/** Only for automated tests, which run their own small websites on this computer. */
export function setWebsitePolicy(next) {
  policy = next ?? defaultPolicy;
}
export const getWebsitePolicy = () => policy;

const busyStates = new Set(['discovering', 'downloading', 'zipping']);
const isBusy = (s) => busyStates.has(s.status);
const touch = (s) => {
  s.lastActivity = Date.now();
};

export function getSession(id) {
  const s = sessions.get(id);
  if (!s) throw notFound('This search has expired. Please start it again.');
  touch(s);
  return s;
}

/** Start searching a website. */
export async function createSession(url) {
  if ([...sessions.values()].filter(isBusy).length >= config.website.maxActive) {
    throw new AppError(503, 'BUSY', 'The server is already searching other websites. Please try again in a few minutes.');
  }
  const id = randomUUID();
  const dir = path.join(config.tempRoot, 'website', id);
  await fs.mkdir(path.join(dir, 'files'), { recursive: true });
  const now = Date.now();
  const host = new URL(url).hostname;
  const s = {
    id, url, host, dir, createdAt: now, lastActivity: now, status: 'discovering', error: null,
    controller: new AbortController(), agents: createAgents(), pacer: createPacer(), robots: null,
    discovery: { phase: 'starting', pagesCrawled: 0, pagesQueued: 0, pdfLinks: 0, checked: 0, errors: 0, stoppedBy: null, startedAt: now, finishedAt: null },
    pages: [], pageErrors: [], items: [], rev: 1,
    download: null, zip: null,
  };
  s.robots = createRobots({ policy, agents: s.agents });
  sessions.set(id, s);
  s.running = runDiscovery(s);
  return s;
}

async function runDiscovery(s) {
  let renderer = null;
  try {
    // Pages are shown in a browser (scripts run, as for a visitor) when one is installed.
    s.discovery.phase = 'starting the browser';
    renderer = await createRenderer({ policy, agents: s.agents, signal: s.controller.signal, robots: s.robots, pacer: s.pacer });
    s.discovery.browser = renderer?.name ?? null;
    const result = await discover(s.url, {
      policy, agents: s.agents, signal: s.controller.signal, robots: s.robots, pacer: s.pacer, renderer,
      onProgress: (state) => { Object.assign(s.discovery, state); },
    });
    Object.assign(s.discovery, result.state, { finishedAt: Date.now(), skippedByRobots: result.skippedByRobots, robotsDelay: result.robotsDelay });
    s.blockedRequests = result.blockedRequests ?? [];
    s.cookies = renderer ? await renderer.cookies() : [];
    s.pages = result.pages.map((p) => ({ url: p.url, title: p.title }));
    s.pageErrors = result.errors.slice(0, 50);
    s.items = result.candidates.map((c, i) => ({ id: String(i + 1), ...c, selectable: c.status === 'ready' || c.status === 'unverified', download: null }));
    s.rev += 1;
    s.status = 'ready';
  } catch (err) {
    s.discovery.finishedAt = Date.now();
    s.status = err.code === 'CANCELLED' ? 'cancelled' : 'failed';
    s.error = err.code === 'CANCELLED' ? null : { code: err.code ?? 'FAILED', message: err instanceof WebsiteError ? err.message : 'The website could not be searched.' };
    if (!(err instanceof WebsiteError)) console.error('[website] search failed:', err);
  } finally {
    await renderer?.close();
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(new WebsiteError('CANCELLED', 'Cancelled.'));
  }, { once: true });
});

/** Download the chosen PDFs (a few at a time), then build the ZIP. */
export function startDownload(s, ids) {
  if (isBusy(s)) throw conflict('BUSY', 'This search is still working. Please wait until it has finished.');
  if (!s.items.length) throw conflict('NOTHING_FOUND', 'No PDFs were found to download.');
  const chosen = s.items.filter((item) => ids.includes(item.id));
  const invalid = chosen.find((item) => !item.selectable);
  if (invalid) throw conflict('NOT_DOWNLOADABLE', `"${itemLabel(invalid)}" cannot be downloaded: ${invalid.reason ?? 'it is not a valid PDF link'}.`);
  if (!chosen.length) throw conflict('NOTHING_SELECTED', 'Please select at least one PDF.');
  // Files that are already downloaded are not downloaded again.
  const todo = chosen.filter((item) => item.download?.status !== 'done' && item.download?.status !== 'duplicate');
  for (const item of chosen) item.selected = true;
  for (const item of todo) item.download = { status: 'waiting', bytes: 0, total: item.size ?? null, attempts: 0, error: null };
  s.running = runDownloads(s, todo);
}

const itemLabel = (item) => item.fileName ?? item.url;

/** Try the failed downloads again. */
export function retryFailed(s) {
  if (isBusy(s)) throw conflict('BUSY', 'This search is still working. Please wait until it has finished.');
  const failed = s.items.filter((item) => item.download?.status === 'failed' || item.download?.status === 'cancelled');
  if (!failed.length) throw conflict('NOTHING_TO_RETRY', 'There are no failed downloads to try again.');
  for (const item of failed) item.download = { status: 'waiting', bytes: 0, total: item.size ?? null, attempts: 0, error: null };
  s.running = runDownloads(s, failed);
}

async function runDownloads(s, todo) {
  s.status = 'downloading';
  s.error = null;
  s.controller = new AbortController();
  const { signal } = s.controller;
  s.download = { startedAt: Date.now(), finishedAt: null, count: todo.length };
  s.rev += 1;
  await removeZip(s);
  const dir = path.join(s.dir, 'files');
  let next = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(config.website.downloadConcurrency, todo.length) }, async () => {
      while (next < todo.length && !signal.aborted) {
        const item = todo[next];
        next += 1;
        await downloadOne(s, item, dir, signal);
      }
    }));
  } finally {
    for (const item of todo) {
      if (item.download.status === 'waiting' || item.download.status === 'downloading') item.download = { ...item.download, status: 'cancelled', error: 'Cancelled before it finished.' };
    }
    markDuplicates(s);
    s.download.finishedAt = Date.now();
    s.rev += 1;
  }
  if (signal.aborted) {
    s.status = 'ready';
    return;
  }
  await buildZip(s);
}

async function downloadOne(s, item, dir, signal) {
  const d = item.download;
  for (;;) {
    d.status = 'downloading';
    d.attempts += 1;
    d.bytes = 0;
    s.rev += 1;
    try {
      const r = await downloadPdf(item, {
        dir, policy, agents: s.agents, signal, robots: s.robots, pacer: s.pacer, cookies: cookieHeader(s.cookies ?? [], item.url),
        onBytes: (bytes, total) => {
          d.bytes = bytes;
          if (total) d.total = total;
        },
      });
      const file = path.join(dir, `${item.id}.pdf`);
      await fs.rename(r.file, file);
      Object.assign(d, { status: 'done', file, size: r.size, sha256: r.sha256, pages: r.pages, encrypted: r.encrypted, warnings: r.warnings, error: null, bytes: r.size, total: r.size });
      item.fileName = r.fileName ?? item.fileName;
      item.finalUrl = r.finalUrl;
      item.size = r.size;
      s.rev += 1;
      return;
    } catch (err) {
      if (err.code === 'CANCELLED' || signal.aborted) {
        d.status = 'cancelled';
        d.error = 'Cancelled before it finished.';
        return;
      }
      if (err.retry && d.attempts <= config.website.retries) {
        d.status = 'waiting';
        d.error = `${err.message} Trying again…`;
        s.rev += 1;
        await sleep(1000 * 3 ** (d.attempts - 1), signal).catch(() => {});
        continue; // a cancellation during the pause is noticed by the next attempt
      }
      d.status = 'failed';
      d.error = err instanceof WebsiteError ? err.message : 'The download failed.';
      d.retryable = Boolean(err.retry);
      if (!(err instanceof WebsiteError)) console.error('[website] download failed:', err);
      s.rev += 1;
      return;
    }
  }
}

/** The same file behind different addresses is kept once; the others are marked as duplicates. */
function markDuplicates(s) {
  const first = new Map();
  for (const item of s.items) {
    const d = item.download;
    if (d?.status !== 'done' && d?.status !== 'duplicate') continue;
    const owner = first.get(d.sha256);
    if (!owner) {
      first.set(d.sha256, item);
      if (d.status === 'duplicate') d.status = 'done';
      continue;
    }
    if (d.status === 'done' && d.file) fs.rm(d.file, { force: true }).catch(() => {});
    Object.assign(d, { status: 'duplicate', file: null, duplicateOf: owner.id, error: null });
  }
}

async function removeZip(s) {
  if (s.zip?.file) await fs.rm(s.zip.file, { force: true });
  s.zip = null;
}

const csvCell = (value) => {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // never a formula in a spreadsheet
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const MANIFEST_STATUS = {
  done: 'Included', duplicate: 'Not included: the same file as another one', failed: 'Not included: download failed',
  cancelled: 'Not included: cancelled', waiting: 'Not included', downloading: 'Not included',
};

/** Names inside the ZIP: one folder for the website; one folder per listing page when that helps. */
function planNames(s, included) {
  const top = safePart(s.host, 'website');
  const groups = new Map();
  for (const item of included) groups.set(item.foundOn ?? '', [...(groups.get(item.foundOn ?? '') ?? []), item]);
  const folders = groups.size >= 2 && included.length / groups.size >= 2;
  const folderName = new Map();
  const folderNamer = createNamer();
  for (const [page, items] of groups) {
    if (!folders) break;
    const title = items[0].foundOnTitle || (page ? new URL(page).pathname.split('/').filter(Boolean).pop() : '') || 'Other';
    folderName.set(page, folderNamer(top, safePart(title, 'Other')));
  }
  const namer = createNamer();
  for (const item of included) {
    const folder = folders ? `${top}/${folderName.get(item.foundOn ?? '')}` : top;
    const fallback = safePart(item.linkText, '') || `document-${item.id}`;
    item.download.zipName = `${folder}/${namer(folder, safePdfName(item.fileName ?? item.linkText, fallback))}`;
  }
  return top;
}

function manifest(s, top) {
  const head = ['File in ZIP', 'Status', 'Size (bytes)', 'Pages', 'SHA-256', 'Source URL', 'Downloaded from', 'Found on page', 'Note'];
  const rows = s.items.map((item) => {
    const d = item.download;
    const status = d ? MANIFEST_STATUS[d.status] : item.selectable ? 'Not selected' : `Not downloadable: ${item.reason ?? item.status}`;
    const note = d?.status === 'duplicate' ? `Same file as ${s.items.find((x) => x.id === d.duplicateOf)?.download?.zipName?.slice(top.length + 1) ?? 'another file'}`
      : d?.status === 'failed' || d?.status === 'cancelled' ? d.error : (d?.warnings ?? []).join(' ');
    const linked = item.linkedAs ? `The page links it to the internal server address ${item.linkedAs}; it was asked of the website itself.` : '';
    return [d?.status === 'done' ? d.zipName.slice(top.length + 1) : '', status, d?.size ?? item.size ?? '', d?.pages ?? '', d?.sha256 ?? '', item.url, item.finalUrl && item.finalUrl !== item.url ? item.finalUrl : '', item.foundOn ?? '', [note, linked].filter(Boolean).join(' ')];
  });
  const lines = [head, ...rows].map((r) => r.map(csvCell).join(','));
  return `\ufeff${lines.join('\r\n')}\r\n`; // with BOM, so that spreadsheet programs read Tamil correctly
}

async function buildZip(s) {
  const included = s.items.filter((item) => item.download?.status === 'done');
  if (!included.length) {
    s.status = 'ready';
    s.zip = { status: 'failed', error: 'No PDF could be downloaded, so there is no ZIP.' };
    return;
  }
  s.status = 'zipping';
  const total = included.reduce((sum, item) => sum + item.download.size, 0);
  s.zip = { status: 'building', written: 0, total };
  s.rev += 1;
  const top = planNames(s, included);
  const stamp = new Date().toISOString().slice(0, 10);
  const fileName = `${safePart(s.host, 'website')}_PDFs_${stamp}.zip`;
  const file = path.join(s.dir, 'archive.zip');
  const manifestName = `${top}/manifest.csv`;
  try {
    const { size } = await writeZip(file, included.map((item) => ({ name: item.download.zipName, file: item.download.file, size: item.download.size })), [{ name: manifestName, data: manifest(s, top) }], {
      signal: s.controller.signal,
      onProgress: (written) => { s.zip.written = written; },
    });
    s.zip.status = 'checking';
    const check = await verifyZip(file, new Map(included.map((item) => [item.download.zipName, item.download.sha256])), [manifestName]);
    s.zip = { status: 'ready', file, fileName, size, files: included.length, checkedFiles: check.files - 1, written: total, total, createdAt: Date.now() };
    s.status = 'done';
  } catch (err) {
    await fs.rm(file, { force: true });
    s.zip = { status: 'failed', error: s.controller.signal.aborted ? 'Cancelled.' : `The ZIP could not be created: ${err.message}` };
    s.status = 'ready';
  }
  s.rev += 1;
}

/** Stop what the session is doing now. */
export function cancelSession(s) {
  s.controller.abort();
}

export async function deleteSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.controller.abort();
  // Files may still be open for a moment: wait until the work has stopped (at most a few seconds).
  await Promise.race([s.running?.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
  s.agents.destroy();
  await fs.rm(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Sessions without activity for the idle time are removed with all their files. */
export async function sweepWebsites(now = Date.now()) {
  await Promise.allSettled([...sessions.values()].filter((s) => !isBusy(s) && now - s.lastActivity >= config.cleanup.batchIdleMs).map((s) => deleteSession(s.id)));
}

export async function deleteAllWebsites() {
  await Promise.allSettled([...sessions.keys()].map((id) => deleteSession(id)));
}

const STOPPED = { pages: 'the page limit was reached', time: 'the time limit was reached', pdfs: 'the limit of PDF links was reached' };

/** What the API shows: never a server path. Items only when they changed since `rev`. */
export function serializeSession(s, rev) {
  const items = s.items;
  const done = items.filter((i) => i.download?.status === 'done');
  const counts = {
    pagesCrawled: s.discovery.pagesCrawled,
    pdfLinks: items.length || s.discovery.pdfLinks,
    valid: items.filter((i) => i.selectable).length,
    duplicates: items.filter((i) => i.status === 'duplicate' || i.download?.status === 'duplicate').length,
    invalid: items.filter((i) => !i.selectable && i.status !== 'duplicate').length,
    unavailable: items.filter((i) => ['internal', 'unreachable', 'blocked'].includes(i.status)).length,
    selected: items.filter((i) => i.download).length,
    downloaded: done.length,
    failed: items.filter((i) => i.download?.status === 'failed' || i.download?.status === 'cancelled').length,
    downloadedBytes: done.reduce((sum, i) => sum + i.download.size, 0),
    zipBytes: s.zip?.status === 'ready' ? s.zip.size : null,
  };
  const active = items.filter((i) => i.download?.status === 'downloading').map((i) => ({ id: i.id, bytes: i.download.bytes, total: i.download.total }));
  const running = items.filter((i) => i.download && ['waiting', 'downloading'].includes(i.download.status));
  const bytesNow = items.reduce((sum, i) => sum + (i.download?.status === 'downloading' ? i.download.bytes : 0), 0);
  return {
    id: s.id,
    url: s.url,
    host: s.host,
    status: s.status,
    error: s.error,
    rev: s.rev,
    discovery: {
      phase: s.discovery.phase, pagesCrawled: s.discovery.pagesCrawled, pagesQueued: s.discovery.pagesQueued, pdfLinks: s.discovery.pdfLinks,
      checked: s.discovery.checked, pageErrors: s.discovery.errors, stoppedBy: s.discovery.stoppedBy ? STOPPED[s.discovery.stoppedBy] : null,
      skippedByRobots: s.discovery.skippedByRobots ?? 0, robotsDelay: s.discovery.robotsDelay ?? null,
      scope: s.discovery.scope ?? null, internalLinks: s.discovery.internalLinks ?? 0,
      browser: s.discovery.browser ?? null, pagesRendered: s.discovery.pagesRendered ?? 0, renderFailed: s.discovery.renderFailed ?? 0,
      requestsBlocked: s.discovery.requestsBlocked ?? 0, blockedList: (s.blockedRequests ?? []).slice(0, 10).map((b) => ({ url: b.url, reason: b.reason })),
      seconds: Math.round(((s.discovery.finishedAt ?? Date.now()) - s.discovery.startedAt) / 1000),
      errorList: s.pageErrors.slice(0, 10),
    },
    counts,
    progress: s.download ? {
      files: s.download.count, finished: s.download.count - running.length, active, bytesNow, finishedAt: s.download.finishedAt,
    } : null,
    zip: s.zip ? {
      status: s.zip.status, size: s.zip.size ?? null, fileName: s.zip.fileName ?? null, files: s.zip.files ?? null, error: s.zip.error ?? null,
      written: s.zip.written ?? 0, total: s.zip.total ?? 0, downloadUrl: s.zip.status === 'ready' ? `/api/website/sessions/${s.id}/zip` : null,
    } : null,
    items: rev !== undefined && Number(rev) === s.rev ? null : items.map((i) => ({
      id: i.id, url: i.url, linkedAs: i.linkedAs ?? null, fileName: i.fileName ? safePdfName(i.fileName) : null, linkText: i.linkText, foundOn: i.foundOn, foundOnTitle: i.foundOnTitle,
      external: i.external, size: i.size, status: i.status, reason: i.reason, selectable: i.selectable,
      download: i.download ? {
        status: i.download.status, bytes: i.download.bytes, total: i.download.total, attempts: i.download.attempts, error: i.download.error,
        pages: i.download.pages ?? null, warnings: i.download.warnings ?? [], zipName: i.download.status === 'done' ? i.download.zipName ?? null : null, duplicateOf: i.download.duplicateOf ?? null,
      } : null,
    })),
  };
}
