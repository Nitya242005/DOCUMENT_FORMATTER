import fs from 'node:fs/promises';
import path from 'node:path';
import { runPipeline, PIPELINES } from '../pipeline/index.js';
import { JOB_STATUS, discardJobOutput } from './batchStore.js';
import { enhanceOnWorker } from './enhancer.js';
import { failedPageRecord } from '../pipeline/stages/enhancePages.js';
import { sanitizeFileName } from '../utils/format.js';
import { sameSpot } from '../imaging/stamps/decisions.js';
import { FILE_KINDS } from '../utils/fileTypes.js';

/** Derive a meaningful output file name from the inputs. */
export function outputFileName(inputs) {
  const first = inputs[0];
  const stripExt = (n) => n.replace(/\.[^.]+$/, '');
  let base;
  if (first.kind === FILE_KINDS.PDF) {
    base = stripExt(first.name);
  } else {
    const folder = first.relativePath && first.relativePath.includes('/') ? first.relativePath.split('/')[0] : null;
    base = folder || (inputs.length === 1 ? stripExt(first.name) : `${stripExt(first.name)}-and-${inputs.length - 1}-more`);
  }
  return `${sanitizeFileName(base, 'cict-document')}_formatted.pdf`;
}

const inputsOf = (job, batch) => job.fileIds.map((id) => batch.files.get(id));

function failure(job, err, logger, fallbackMessage) {
  if (!job.cancelled) logger.error(`[job ${job.id}] failed:`, err);
  return {
    code: err.name === 'CancelledError' ? 'CANCELLED' : 'PROCESSING_FAILED',
    message: err.userFacing || err.name === 'CancelledError' ? err.message : fallbackMessage,
  };
}

const VERSION_NAMES = { original: '_original-quality', lossless: '_lossless', checked: '_compressed' };

async function finishOutput(job, ctx, fileName) {
  const finalPath = path.join(job.dir, 'output.pdf');
  await fs.rename(ctx.document.path, finalPath);
  const { size } = await fs.stat(finalPath);
  // The same document in other versions: as it was, without loss, or compressed (see compress.js).
  const versions = [];
  for (const version of ctx.document.versions ?? []) {
    const recommended = version.path === ctx.document.path;
    const ownPath = recommended ? finalPath : path.join(job.dir, `output-${version.id}.pdf`);
    if (!recommended) await fs.rename(version.path, ownPath);
    versions.push({ ...version, recommended, path: ownPath, fileName: recommended ? fileName : fileName.replace(/\.pdf$/, `${VERSION_NAMES[version.id]}.pdf`) });
  }
  job.output = {
    path: finalPath, fileName, size, pages: ctx.document.pages, watermark: ctx.document.watermark ?? null,
    compression: ctx.document.compression ?? null, versions, deleted: false,
  };
}

/**
 * Execute a job in the background. The HTTP request that created the job has
 * already returned; clients follow progress via GET /api/jobs/:id.
 *
 * enhancement 'none'      → straight to a finished PDF (Phase 1 behaviour)
 * enhancement 'adaptive'  → pages analysed and enhanced, then status 'review'
 */
export async function executeJob(job, batch, logger = console) {
  const inputs = inputsOf(job, batch);
  const adaptive = job.options.enhancement === 'adaptive';
  job.status = JOB_STATUS.PROCESSING;
  job.progress = { stage: 'Starting', completed: 0, total: inputs.length, percent: 0, message: 'Starting' };

  try {
    await fs.mkdir(job.dir, { recursive: true });
    const fileName = outputFileName(inputs);
    const ctx = await runPipeline({
      inputs,
      options: job.options,
      workDir: job.dir,
      title: fileName.replace(/_formatted\.pdf$/, ''),
      stages: adaptive ? PIPELINES.enhance : PIPELINES.direct,
      requireDocument: !adaptive,
      lean: Boolean(job.lean),
      onProgress: (p) => { job.progress = p; },
      isCancelled: () => job.cancelled === true,
    });

    if (adaptive) {
      job.pages = ctx.pages;
      job.status = JOB_STATUS.REVIEW;
      job.progress = { stage: 'Review', completed: ctx.pages.length, total: ctx.pages.length, percent: 100, message: 'Pages enhanced: review the result, then generate the PDF' };
    } else {
      await finishOutput(job, ctx, fileName);
      job.status = JOB_STATUS.COMPLETED;
      job.progress = { stage: 'Done', completed: inputs.length, total: inputs.length, percent: 100, message: 'Your PDF is ready' };
    }
  } catch (err) {
    job.status = JOB_STATUS.FAILED;
    job.error = failure(job, err, logger, adaptive
      ? 'The pages could not be analysed. Please check your files and try again.'
      : 'The document could not be generated. Please check your files and try again.');
    await fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
  } finally {
    job.finishedAt = Date.now();
  }
}

/** Adaptive mode: build the PDF from the reviewed pages. */
export async function buildJob(job, batch, logger = console) {
  const inputs = inputsOf(job, batch);
  job.status = JOB_STATUS.PROCESSING;
  job.buildError = null;
  job.progress = { stage: 'Building PDF', completed: 0, total: job.pages.length, percent: 0, message: 'Building PDF' };
  try {
    await discardJobOutput(job);
    job.output = null;
    const fileName = outputFileName(inputs);
    const ctx = await runPipeline({
      inputs,
      options: job.options,
      workDir: job.dir,
      title: fileName.replace(/_formatted\.pdf$/, ''),
      enhancedPages: job.pages,
      stages: PIPELINES.build,
      onProgress: (p) => { job.progress = p; },
      isCancelled: () => job.cancelled === true,
    });
    await finishOutput(job, ctx, fileName);
    job.downloadedAt = null;
    job.status = JOB_STATUS.COMPLETED;
    job.progress = { stage: 'Done', completed: job.pages.length, total: job.pages.length, percent: 100, message: 'Your PDF is ready' };
  } catch (err) {
    // Keep the reviewed pages so the user can simply try again.
    job.status = JOB_STATUS.REVIEW;
    job.buildError = failure(job, err, logger, 'The PDF could not be generated. Please try again.');
  } finally {
    job.finishedAt = Date.now();
  }
}

/**
 * Re-process one page with the user's choices: `strategy` ('auto', a strategy
 * id, or 'original') and `edgeCleaning`, `noiseRemoval` and `stampRemoval` (on or off
 * for this page), and `stamp` ({ bbox, action: 'remove'|'keep'|'auto' }: what to do with
 * one detected stamp; 'auto' forgets an earlier choice). A choice that is left out keeps
 * its current value.
 */
export async function reprocessPage(job, index, choice) {
  const previous = job.pages[index];
  const strategy = choice.strategy ?? previous.requestedStrategy ?? 'auto';
  const edgeCleaning = choice.edgeCleaning ?? previous.requestedEdgeCleaning ?? true;
  const noiseRemoval = choice.noiseRemoval ?? previous.requestedNoiseRemoval ?? true;
  const stampRemoval = choice.stampRemoval ?? previous.requestedStampRemoval ?? true;
  let stampDecisions = previous.stampDecisions ?? [];
  if (choice.stamp) {
    const { bbox, action } = choice.stamp;
    stampDecisions = stampDecisions.filter((d) => !sameSpot(d.bbox, bbox));
    if (action !== 'auto') stampDecisions.push({ bbox, action });
  }
  const task = {
    pageId: previous.pageId,
    index: previous.index,
    sourceFileId: previous.sourceFileId,
    sourceName: previous.sourceName,
    sourcePage: previous.sourcePage,
    alreadyWatermarked: previous.alreadyWatermarked,
    watermarkAnyway: previous.watermarkAnyway,
    source: {
      ...previous.source,
      // PDF pages were rendered once; reuse that render and its page geometry.
      cachedRaster: previous.source.type === 'pdf' && previous.width
        ? { pageWidthPt: previous.pageWidthPt, pageHeightPt: previous.pageHeightPt, density: previous.density, limited: previous.limited }
        : undefined,
    },
  };
  let record;
  try {
    record = { ...task, ...(await enhanceOnWorker({ ...task, outDir: path.join(job.dir, 'pages'), strategy, edgeCleaning, noiseRemoval, stampRemoval, stampDecisions })), error: null };
  } catch (err) {
    record = { ...failedPageRecord(task, err), requestedStrategy: strategy, requestedEdgeCleaning: edgeCleaning, requestedNoiseRemoval: noiseRemoval, requestedStampRemoval: stampRemoval, stampDecisions };
  }
  record.source = { ...task.source, cachedRaster: undefined };
  job.pages[index] = { ...record, version: (previous.version ?? 1) + 1 };
  await outdateOutput(job);
  return job.pages[index];
}

/** The generated PDF no longer matches the pages: back to the review. */
export async function outdateOutput(job) {
  if (!job.output) return;
  await discardJobOutput(job);
  job.output = null;
  job.status = JOB_STATUS.REVIEW;
}
