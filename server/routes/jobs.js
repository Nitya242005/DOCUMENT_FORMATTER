import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import * as store from '../services/batchStore.js';
import { buildJob, outdateOutput, reprocessPage } from '../services/jobRunner.js';
import { getEnhancerPool } from '../services/enhancer.js';
import { STRATEGY_CHOICES } from '../imaging/enhance/strategies.js';
import { parseOptions } from '../pipeline/options.js';
import { planPages } from '../watermark/pages.js';
import { frameOf, renderFinalPage } from '../watermark/preview.js';
import { badRequest, conflict, gone, notFound } from '../utils/errors.js';
import { contentDisposition } from '../utils/format.js';

const router = Router();

router.get('/:jobId', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(store.serializeJob(store.getJob(req.params.jobId)));
  } catch (err) {
    next(err);
  }
});

/**
 * Stream the generated PDF. After the first complete download the file is
 * kept for a short grace period (for retries), then deleted by the sweeper.
 */
router.get('/:jobId/download', (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    if (job.status !== store.JOB_STATUS.COMPLETED) {
      throw conflict('NOT_READY', job.status === store.JOB_STATUS.FAILED
        ? 'Processing failed, so there is nothing to download.'
        : 'The PDF is still being generated.');
    }
    if (!job.output || job.output.deleted) {
      throw gone('This PDF has been removed from the server after download. Please process the files again.');
    }

    // ?version=original, lossless or checked: one of the versions of this PDF (Phase 7).
    const { version } = req.query;
    const file = version === undefined ? job.output : job.output.versions.find((v) => v.id === version);
    if (!file) throw notFound('This version of the PDF does not exist.');
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Length': String(file.size),
      'Content-Disposition': contentDisposition(file.fileName),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    const stream = createReadStream(file.path);
    stream.on('error', (err) => next(err));
    res.on('finish', () => {
      if (!job.downloadedAt) job.downloadedAt = Date.now();
    });
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Adaptive mode: review, per-page override and PDF generation
// ---------------------------------------------------------------------------

function pageOf(job, rawIndex) {
  if (!job.pages) throw conflict('NO_PAGES', 'This job has no enhanced pages to review.');
  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 0 || index >= job.pages.length) throw notFound('That page does not exist.');
  return { index, page: job.pages[index] };
}

router.get('/:jobId/pages', (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    if (!job.pages) throw conflict('NO_PAGES', 'Pages are not available until analysis has finished.');
    res.set('Cache-Control', 'no-store');
    res.json({ jobId: job.id, status: job.status, pages: job.pages.map(store.serializePage) });
  } catch (err) {
    next(err);
  }
});

const IMAGE_TYPES = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', 'gray-png': 'image/png' };

/**
 * Page images for the comparison viewer.
 *   before / after   ~1600 px previews (fit-to-screen viewing)
 *   thumb            small processed thumbnail
 *   original / processed   full resolution, for 100% and 200% zoom
 *   cleaned / cleaned-full the page after edge cleaning only (preview / full
 *                          resolution); same as the original when nothing changed
 *   regions                transparent overlay of the detected edge artefacts
 *   enhanced / enhanced-full  the enhanced page before noise removal (preview /
 *                          full resolution); same as the final page when nothing changed
 *   noise-regions          transparent overlay of the detected noise
 *   stamped / stamped-full the page before stamp removal (preview / full resolution);
 *                          same as the final page when no stamp was removed
 *   stamp-regions          transparent overlay of the detected stamps
 */
router.get('/:jobId/pages/:index/image/:variant', (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    const { page } = pageOf(job, req.params.index);
    const originalFull = page.source.type === 'pdf'
      ? { path: path.join(job.dir, 'pages', `${page.pageId}-original.png`), type: 'image/png' }
      : { path: page.source.path, type: IMAGE_TYPES[page.source.format] ?? 'application/octet-stream' };
    const processedFull = page.output.format === 'gray-png' ? { path: page.output.path, type: 'image/png' } : originalFull;
    const variants = {
      before: page.files && { path: page.files.previewOriginal, type: 'image/jpeg' },
      after: page.files && { path: page.files.previewProcessed, type: 'image/jpeg' },
      thumb: page.files && { path: page.files.thumb, type: 'image/jpeg' },
      original: page.files && originalFull,
      processed: page.files && processedFull,
      cleaned: page.files && { path: page.files.cleanedPreview ?? page.files.previewOriginal, type: 'image/jpeg' },
      'cleaned-full': page.files && (page.files.cleaned ? { path: page.files.cleaned, type: 'image/png' } : originalFull),
      regions: page.files?.regions && { path: page.files.regions, type: 'image/png' },
      enhanced: page.files && { path: page.files.enhancedPreview ?? page.files.previewProcessed, type: 'image/jpeg' },
      'enhanced-full': page.files && (page.files.enhanced ? { path: page.files.enhanced, type: 'image/png' } : processedFull),
      stamped: page.files && { path: page.files.stampedPreview ?? page.files.previewProcessed, type: 'image/jpeg' },
      'stamped-full': page.files && (page.files.stamped ? { path: page.files.stamped, type: 'image/png' } : processedFull),
      'stamp-regions': page.files?.stampRegions && { path: page.files.stampRegions, type: 'image/png' },
      'noise-regions': page.files?.noiseRegions && { path: page.files.noiseRegions, type: 'image/png' },
    };
    if (!Object.hasOwn(variants, req.params.variant)) throw notFound('Unknown image variant.');
    const file = variants[req.params.variant];
    if (!file) throw notFound('No preview is available for this page.');
    // URLs carry ?v=<page version>, so a changed page never shows a stale image.
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(file.type).sendFile(file.path, (err) => {
      if (err && !res.headersSent) next(notFound('This preview is no longer available.'));
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Phase 6: the watermark in the review
// ---------------------------------------------------------------------------

const pageSizeOf = (job, req) => parseOptions({ pageSize: req.query.pageSize ?? job.options.pageSize }).pageSize;
const share = (v) => Math.round(v * 1e5) / 1e5;

/**
 * Where the watermark goes on every page, for a page size (?pageSize=). `box` is given as
 * shares of the PDF page, from its top left; `frame` is the size of the full-resolution preview.
 */
router.get('/:jobId/watermark', (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    if (!job.pages) throw conflict('NO_PAGES', 'Pages are not available until analysis has finished.');
    const pages = planPages(job.pages, pageSizeOf(job, req)).map((p, index) => {
      if (!p) return { index, status: 'later', note: 'This page could not be processed. The watermark is placed when the PDF is generated.', box: null, key: 'later' };
      const { sheet, box } = p;
      const frame = frameOf(sheet, job.pages[index].width);
      return {
        index,
        status: p.status,
        note: p.note,
        pageMm: [sheet.pageWidth, sheet.pageHeight].map((v) => Math.round((v * 25.4) / 72)),
        frame: { width: frame.width, height: frame.height },
        fontSize: box ? Math.round(box.size * 10) / 10 : null,
        box: box ? {
          x: share(box.x / sheet.pageWidth),
          y: share(1 - (box.y + box.height) / sheet.pageHeight),
          width: share(box.width / sheet.pageWidth),
          height: share(box.height / sheet.pageHeight),
        } : null,
        key: `${p.place ?? p.status}-${p.tone ?? 0}`, // changes whenever the preview does
      };
    });
    res.set('Cache-Control', 'no-store');
    res.json({ pages });
  } catch (err) {
    next(err);
  }
});

/**
 * Picture of the final PDF page (?pageSize=, ?watermark=false to leave the watermark out,
 * ?full=true for full resolution).
 */
router.get('/:jobId/pages/:index/final', async (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    const { index, page } = pageOf(job, req.params.index);
    if (!page.files) throw notFound('No preview is available for this page.');
    const pageSize = pageSizeOf(job, req);
    const plan = planPages(job.pages, pageSize)[index];
    const shown = req.query.watermark !== 'false' && plan.box ? plan : null;
    const full = req.query.full === 'true';
    const name = `${page.pageId}-final-${page.version ?? 1}-${pageSize}-${shown ? `${plan.place}-${plan.tone}` : 'plain'}`;
    const target = path.join(job.dir, 'pages', `${name}.${full ? 'png' : 'jpg'}`);
    if (!(await fs.stat(target).catch(() => null))) {
      await renderFinalPage({ imagePath: page.output.path, imageWidth: page.width, imageHeight: page.height, sheet: plan.sheet, plan: shown, side: full ? null : 1600, target });
    }
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(full ? 'image/png' : 'image/jpeg').sendFile(target, (err) => {
      if (err && !res.headersSent) next(notFound('This preview is no longer available.'));
    });
  } catch (err) {
    next(err);
  }
});

/**
 * For a page whose bottom is full: { place: 'anyway' } puts the watermark over it where it
 * covers the least; { place: 'auto' } protects the page again.
 */
router.post('/:jobId/pages/:index/watermark', async (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    if (job.status !== store.JOB_STATUS.REVIEW && job.status !== store.JOB_STATUS.COMPLETED) {
      throw conflict('NOT_REVIEWABLE', 'Pages can only be changed after analysis has finished and while no PDF is being built.');
    }
    const { page } = pageOf(job, req.params.index);
    if (!['auto', 'anyway'].includes(req.body?.place)) throw badRequest('INVALID_OPTIONS', 'place must be "auto" or "anyway".');
    if (page.busy) throw conflict('PAGE_BUSY', 'This page is already being re-processed.');
    page.watermarkAnyway = req.body.place === 'anyway';
    await outdateOutput(job);
    res.json({ page: store.serializePage(page), job: store.serializeJob(job) });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Phase 7: compression report and the compressed page
// ---------------------------------------------------------------------------

function finishedOutput(job) {
  if (job.status !== store.JOB_STATUS.COMPLETED || !job.output) throw conflict('NOT_READY', 'The PDF has not been generated yet.');
  if (job.output.deleted) throw gone('This PDF has been removed from the server after download. Please generate it again.');
  return job.output;
}

/** The compression report with every page: sizes, resolution, colours, method and quality figures. */
router.get('/:jobId/compression', (req, res, next) => {
  try {
    const { compression } = finishedOutput(store.getJob(req.params.jobId));
    res.set('Cache-Control', 'no-store');
    res.json(compression);
  } catch (err) {
    next(err);
  }
});

/** A page of the finished PDF, read back from the file, with the pixels of the page image (?full=true) or as a preview. */
router.get('/:jobId/pages/:index/compressed', async (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    const { index, page } = pageOf(job, req.params.index);
    const output = finishedOutput(job);
    const plan = planPages(job.pages, job.options.pageSize)[index];
    if (!plan) throw notFound('No preview is available for this page.');
    const frame = frameOf(plan.sheet, page.width);
    const width = req.query.full === 'true' ? frame.width : Math.min(frame.width, Math.round((1600 * frame.width) / Math.max(frame.width, frame.height)));
    // Short names: Windows limits the length of a path. A new PDF never shows pictures of an earlier one.
    output.id ??= randomUUID().slice(0, 8);
    const target = path.join(job.dir, 'pages', `pdf-${output.id}-${index}-${width}.png`);
    if (!(await fs.stat(target).catch(() => null))) {
      const partial = `${target}.${randomUUID().slice(0, 8)}`;
      await getEnhancerPool().run({ kind: 'pdf-page-picture', path: output.path, page: index, width, target: partial });
      await fs.rename(partial, target).catch(() => fs.rm(partial, { force: true }));
    }
    res.set('Cache-Control', 'private, max-age=86400');
    res.type('image/png').sendFile(target, (err) => {
      if (err && !res.headersSent) next(notFound('This preview is no longer available.'));
    });
  } catch (err) {
    next(err);
  }
});

const STAMP_ACTIONS = ['remove', 'keep', 'auto'];
const STRATEGY_IDS = STRATEGY_CHOICES.map((c) => c.id);

/**
 * Re-process one page with other choices:
 *   { strategy?: 'auto' | <strategy id> | 'original', edgeCleaning?: true | false, noiseRemoval?: true | false,
 *     stampRemoval?: true | false, stamp?: { id, action: 'remove' | 'keep' | 'auto' } }
 * `stamp` decides about one detected stamp: take it off, keep (or restore) it, or let the
 * program decide again.
 * At least one is needed; the others keep their current values.
 */
router.post('/:jobId/pages/:index/strategy', async (req, res, next) => {
  let page;
  try {
    const job = store.getJob(req.params.jobId);
    if (job.status !== store.JOB_STATUS.REVIEW && job.status !== store.JOB_STATUS.COMPLETED) {
      throw conflict('NOT_REVIEWABLE', 'Pages can only be changed after analysis has finished and while no PDF is being built.');
    }
    ({ page } = pageOf(job, req.params.index));
    const { strategy, edgeCleaning, noiseRemoval, stampRemoval, stamp } = req.body ?? {};
    for (const [key, value] of Object.entries({ edgeCleaning, noiseRemoval, stampRemoval })) {
      if (value !== undefined && typeof value !== 'boolean') throw badRequest('INVALID_OPTIONS', `${key} must be true or false.`);
    }
    const onlySwitches = strategy === undefined && [edgeCleaning, noiseRemoval, stampRemoval, stamp].some((v) => v !== undefined);
    if (!onlySwitches && !STRATEGY_IDS.includes(strategy)) {
      throw badRequest('INVALID_STRATEGY', `Unknown strategy "${strategy}". Use one of: ${STRATEGY_IDS.join(', ')}.`);
    }
    let stampChoice;
    if (stamp !== undefined) {
      if (!STAMP_ACTIONS.includes(stamp?.action)) throw badRequest('INVALID_OPTIONS', `A stamp decision must be one of: ${STAMP_ACTIONS.join(', ')}.`);
      const known = page.stamps?.detections?.find((d) => d.id === stamp.id);
      if (!known) throw notFound('This stamp was not found on the page.');
      stampChoice = { bbox: known.bbox, action: stamp.action };
    }
    if (page.busy) throw conflict('PAGE_BUSY', 'This page is already being re-processed.');
    page.busy = true;
    const updated = await reprocessPage(job, page.index, { strategy, edgeCleaning, noiseRemoval, stampRemoval, stamp: stampChoice });
    res.json({ page: store.serializePage(updated), job: store.serializeJob(job) });
  } catch (err) {
    next(err);
  } finally {
    if (page) page.busy = false;
  }
});

/** Generate the PDF from the reviewed pages: { pageSize?, watermark?: true | false } */
router.post('/:jobId/build', (req, res, next) => {
  try {
    const job = store.getJob(req.params.jobId);
    if (!job.pages) throw conflict('NO_PAGES', 'There are no enhanced pages to build a PDF from.');
    if (job.status === store.JOB_STATUS.PROCESSING || job.status === store.JOB_STATUS.QUEUED) {
      throw conflict('ALREADY_PROCESSING', 'The PDF is already being generated.');
    }
    if (job.pages.some((p) => p.busy)) throw conflict('PAGE_BUSY', 'Please wait until page re-processing has finished.');
    const batch = store.getBatch(job.batchId);
    if (job.fileIds.some((id) => !batch.files.has(id))) {
      throw conflict('STALE_JOB', 'The uploaded files have changed since these pages were analysed. Please process the document again.');
    }
    if (req.body?.pageSize !== undefined) job.options = { ...job.options, pageSize: parseOptions({ pageSize: req.body.pageSize }).pageSize };
    if (req.body?.watermark !== undefined) job.options = { ...job.options, watermark: parseOptions({ watermark: req.body.watermark }).watermark };
    buildJob(job, batch); // runs in the background
    res.status(202).json(store.serializeJob(job));
  } catch (err) {
    next(err);
  }
});

export default router;
