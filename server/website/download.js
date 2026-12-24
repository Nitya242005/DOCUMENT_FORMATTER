import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { config } from '../config.js';
import { getEnhancerPool } from '../services/enhancer.js';
import { nameFromDisposition, nameFromUrl } from './names.js';
import { WebsiteError, fetchSafely, retryAfter } from './net.js';

/**
 * Download one PDF to a temporary file, streaming: the file is never held in memory.
 * The bytes are stored exactly as the server sends them; nothing in the PDF is changed.
 *
 * Checks, in this order:
 *   1. the answer is a success (200), and robots.txt allows the address (also after redirects);
 *   2. the first kilobyte holds the PDF signature "%PDF-"; an HTML page (an error or login
 *      page sent as a "PDF") is recognised and stopped at once;
 *   3. the number of bytes matches Content-Length (an interrupted download is caught);
 *   4. the end-of-file marker %%EOF is there (if the server gave no length, its absence means
 *      the file is probably cut off);
 *   5. the PDF can be opened and has pages (pdf-lib, and PDF.js as second reader).
 * Resolves with { file, size, sha256, fileName, pages, encrypted, warnings }.
 */

export class DownloadError extends WebsiteError {
  constructor(code, message, { retry = false } = {}) {
    super(code, message);
    this.retry = retry; // worth trying again automatically
  }
}

const HTML_START = /^\s*(<!doctype|<html|<head|<body|<\?xml|<!--|<script|<meta|<title)/i;

async function freeSpace(dir) {
  try {
    const s = await fs.statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

/** Look for "%%EOF" near the end of a file. */
async function hasEndMarker(file, size) {
  const handle = await fs.open(file, 'r');
  try {
    const length = Math.min(size, 4096);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.includes('%%EOF');
  } finally {
    await handle.close();
  }
}

export async function downloadPdf(item, { dir, policy, agents, signal, robots, pacer, cookies = '', onBytes = () => {} }) {
  const url = new URL(item.url);
  const rules = await robots.get(url.origin);
  if (!rules.isAllowed(url)) throw new DownloadError('ROBOTS', 'robots.txt does not allow downloading this file.');
  if (rules.delay) pacer.setDelay(url.host, rules.delay);
  await pacer.wait(url.host, signal);

  let res;
  try {
    res = await fetchSafely(url, {
      policy, agents, signal, compressed: false,
      // Asked for the way a visitor's browser asks after clicking the link on its page.
      headers: { Accept: 'application/pdf,*/*;q=0.8', ...(item.foundOn ? { Referer: item.foundOn } : {}), ...(cookies ? { Cookie: cookies } : {}) },
      allowRedirect: (next) => next.origin !== url.origin || rules.isAllowed(next),
    });
  } catch (err) {
    if (err.code === 'CANCELLED' || err.code?.startsWith('BLOCKED') || err.code === 'REDIRECT_LOOP' || err.code === 'TOO_MANY_REDIRECTS') throw err;
    throw new DownloadError(err.code ?? 'NETWORK', err.message, { retry: true });
  }
  if (res.status !== 200) {
    res.raw.resume();
    const temporary = res.status === 408 || res.status === 429 || res.status >= 500;
    const meaning = { 401: 'a login is required', 403: 'access is not allowed', 404: 'the file was not found', 410: 'the file was removed', 429: 'the website asks to slow down' }[res.status]
      ?? (res.status >= 500 ? 'an error on the website\'s own server, which could not deliver the file' : null);
    if (res.status === 429 || res.status === 503) pacer.pause(url.host, retryAfter(res.headers));
    throw new DownloadError('HTTP', `The website answered with status ${res.status}${meaning ? `: ${meaning}` : ''}.`, { retry: temporary });
  }
  const expected = res.encoded ? null : Number(res.headers['content-length']) || null;
  if (expected && (await freeSpace(dir)) - expected < config.website.minFreeBytes) {
    res.raw.destroy();
    throw new DownloadError('DISK_FULL', 'There is not enough free disk space on the server for this file.');
  }

  const file = path.join(dir, `${randomUUID()}.part`);
  const hash = createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  const check = new Transform({
    transform(chunk, _, done) {
      if (head.length < 1024) {
        head = Buffer.concat([head, chunk]).subarray(0, 1024);
        if (head.length >= 1024 || head.includes('%PDF-')) {
          if (!head.includes('%PDF-')) {
            const html = HTML_START.test(head.toString('latin1')) || /html/i.test(String(res.headers['content-type'] ?? ''));
            return done(new DownloadError('NOT_PDF', html
              ? 'The link returned a web page (for example an error or login page), not a PDF.'
              : 'The file is not a PDF (the PDF signature is missing).'));
          }
        }
      }
      size += chunk.length;
      hash.update(chunk);
      onBytes(size, expected);
      done(null, chunk);
    },
    flush(done) {
      if (!head.includes('%PDF-')) {
        const html = HTML_START.test(head.toString('latin1')) || /html/i.test(String(res.headers['content-type'] ?? ''));
        return done(new DownloadError('NOT_PDF', html ? 'The link returned a web page (for example an error or login page), not a PDF.' : 'The file is not a PDF (the PDF signature is missing).'));
      }
      done();
    },
  });
  try {
    // An interrupted connection ends the body early without an error on some servers: the length check catches it.
    await pipeline(res.body, check, createWriteStream(file), { signal });
  } catch (err) {
    await fs.rm(file, { force: true });
    if (err instanceof DownloadError) throw err;
    if (err.name === 'AbortError' || signal?.aborted) throw new WebsiteError('CANCELLED', 'Cancelled.');
    if (err instanceof WebsiteError) throw new DownloadError(err.code, err.message, { retry: true });
    throw new DownloadError('INTERRUPTED', 'The download was interrupted.', { retry: true });
  }
  const remove = () => fs.rm(file, { force: true });
  if (res.raw.aborted || (expected && size !== expected) || (res.raw.complete === false)) {
    await remove();
    throw new DownloadError('INCOMPLETE', `The download was interrupted (${size.toLocaleString('en')} of ${expected ? expected.toLocaleString('en') : 'unknown'} bytes).`, { retry: true });
  }
  const warnings = [];
  if (!(await hasEndMarker(file, size))) {
    if (!expected) {
      await remove();
      throw new DownloadError('INCOMPLETE', 'The file seems cut off: the PDF end-of-file marker is missing.', { retry: true });
    }
    warnings.push('The PDF has no end-of-file marker, but it can be opened.');
  }
  let info;
  try {
    info = await getEnhancerPool().run({ kind: 'check-pdf', path: file });
  } catch (err) {
    await remove();
    throw new DownloadError('DAMAGED', `The PDF is damaged and cannot be opened (${err.message}).`);
  }
  if (info.encrypted) warnings.push('The PDF is protected with a password or permissions.');
  return {
    file, size, sha256: hash.digest('hex'), pages: info.pages, encrypted: info.encrypted, warnings,
    finalUrl: res.url,
    fileName: nameFromDisposition(res.headers['content-disposition']) ?? item.fileName ?? nameFromUrl(res.url) ?? nameFromUrl(item.url),
  };
}
