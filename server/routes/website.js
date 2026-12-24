import { Router } from 'express';
import { createReadStream } from 'node:fs';
import { badRequest, conflict, gone } from '../utils/errors.js';
import { contentDisposition } from '../utils/format.js';
import { validateWebsiteUrl } from '../utils/urlValidation.js';
import { WebsiteError, checkUrl } from '../website/net.js';
import { cancelSession, createSession, deleteSession, getSession, getWebsitePolicy, retryFailed, serializeSession, startDownload } from '../website/sessions.js';
import { checkWebsite } from '../website/check.js';

/**
 * Phase 8: bulk PDF download from a website.
 *
 *   POST   /api/website/check                 { url } → is it valid, reachable, allowed by robots.txt?
 *   POST   /api/website/sessions              { url } → start searching for PDFs (202)
 *   GET    /api/website/sessions/:id?rev=n    progress, counts and the list of PDFs (the list only if it changed)
 *   POST   /api/website/sessions/:id/download { ids: [...] } or { all: true } → download, then build the ZIP
 *   POST   /api/website/sessions/:id/retry    try the failed downloads again
 *   POST   /api/website/sessions/:id/cancel   stop searching or downloading
 *   GET    /api/website/sessions/:id/zip      the ZIP
 *   DELETE /api/website/sessions/:id          delete everything of this search
 */
const router = Router();

/** The form of the address, then the network policy (private and local addresses, ports). */
function checked(input) {
  const result = validateWebsiteUrl(input, { localCheck: false });
  if (!result.valid) return result;
  try {
    checkUrl(result.normalizedUrl, getWebsitePolicy());
  } catch (err) {
    if (err instanceof WebsiteError) return { valid: false, message: err.message };
    throw err;
  }
  return result;
}

const validUrl = (body) => {
  const result = checked(body?.url);
  if (!result.valid) throw badRequest('INVALID_URL', result.message);
  return result.normalizedUrl;
};

router.post('/check', async (req, res, next) => {
  try {
    const result = checked(req.body?.url);
    if (!result.valid) return res.status(422).json(result);
    res.json({ ...result, ...(await checkWebsite(result.normalizedUrl)) });
  } catch (err) {
    next(err);
  }
});

router.post('/sessions', async (req, res, next) => {
  try {
    const s = await createSession(validUrl(req.body));
    res.status(202).json(serializeSession(s));
  } catch (err) {
    next(err);
  }
});

router.get('/sessions/:id', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(serializeSession(getSession(req.params.id), req.query.rev));
  } catch (err) {
    next(err);
  }
});

router.post('/sessions/:id/download', (req, res, next) => {
  try {
    const s = getSession(req.params.id);
    const { ids, all } = req.body ?? {};
    let chosen;
    if (all === true) chosen = s.items.filter((i) => i.selectable).map((i) => i.id);
    else if (Array.isArray(ids) && ids.every((id) => typeof id === 'string') && ids.length <= 100_000) chosen = [...new Set(ids)];
    else throw badRequest('INVALID_SELECTION', 'Send { ids: [...] } or { all: true }.');
    startDownload(s, chosen);
    res.status(202).json(serializeSession(s));
  } catch (err) {
    next(err);
  }
});

router.post('/sessions/:id/retry', (req, res, next) => {
  try {
    const s = getSession(req.params.id);
    retryFailed(s);
    res.status(202).json(serializeSession(s));
  } catch (err) {
    next(err);
  }
});

router.post('/sessions/:id/cancel', (req, res, next) => {
  try {
    const s = getSession(req.params.id);
    cancelSession(s);
    res.json(serializeSession(s));
  } catch (err) {
    next(err);
  }
});

router.get('/sessions/:id/zip', (req, res, next) => {
  try {
    const s = getSession(req.params.id);
    if (!s.zip) throw conflict('NOT_READY', 'The ZIP has not been created yet.');
    if (s.zip.status !== 'ready') throw conflict('NOT_READY', s.zip.error ?? 'The ZIP is still being created.');
    const stream = createReadStream(s.zip.file);
    stream.on('error', () => next(gone('The ZIP is no longer available. Please download the PDFs again.')));
    res.set({
      'Content-Type': 'application/zip',
      'Content-Length': String(s.zip.size),
      'Content-Disposition': contentDisposition(s.zip.fileName),
      'Cache-Control': 'no-store',
    });
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

router.delete('/sessions/:id', async (req, res, next) => {
  try {
    await deleteSession(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

export default router;
