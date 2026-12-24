import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { notFound, conflict } from '../utils/errors.js';
import { watermarkOn } from '../pipeline/options.js';

/**
 * In-memory registry of upload batches and processing jobs.
 *
 * A *batch* is one user's working set of uploaded files, stored in its own
 * temporary folder. A *job* is one processing run over an ordered selection
 * of a batch's files. Everything lives under config.tempRoot and is removed
 * on reset, after inactivity, or (for outputs) shortly after download.
 *
 * The store is deliberately simple; swapping it for Redis/SQLite later only
 * requires re-implementing this module's exported functions.
 */

const batches = new Map();
const jobs = new Map();
/** Several PDFs processed one after the other, each as its own document (see seriesRunner.js). */
const seriesById = new Map();

export const SERIES_STATUS = Object.freeze({ PROCESSING: 'processing', ZIPPING: 'zipping', DONE: 'done', FAILED: 'failed', CANCELLED: 'cancelled' });

export const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  PROCESSING: 'processing',
  /** Adaptive mode: pages enhanced and waiting for the user's review. */
  REVIEW: 'review',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

export async function createBatch() {
  const id = randomUUID();
  const dir = path.join(config.tempRoot, id);
  await fs.mkdir(path.join(dir, 'uploads'), { recursive: true });
  await fs.mkdir(path.join(dir, 'thumbs'), { recursive: true });
  await fs.mkdir(path.join(dir, 'jobs'), { recursive: true });
  const now = Date.now();
  const batch = { id, dir, createdAt: now, lastActivity: now, files: new Map(), totalBytes: 0, activeJobId: null, jobIds: [], seriesIds: [], activeSeriesId: null };
  batches.set(id, batch);
  return batch;
}

export function getBatch(id) {
  const batch = batches.get(id);
  if (!batch) throw notFound('This upload session has expired or was reset. Please upload your files again.');
  batch.lastActivity = Date.now();
  return batch;
}

export function isSeriesRunning(series) {
  return Boolean(series && (series.status === SERIES_STATUS.PROCESSING || series.status === SERIES_STATUS.ZIPPING));
}

export function isBatchBusy(batch) {
  const job = batch.activeJobId ? jobs.get(batch.activeJobId) : null;
  if (isSeriesRunning(batch.activeSeriesId ? seriesById.get(batch.activeSeriesId) : null)) return true;
  return Boolean(job && (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.PROCESSING));
}

/** Stop whatever the batch is processing (a job, or a series and its current job). */
export function cancelBatchWork(batch) {
  const series = batch.activeSeriesId ? seriesById.get(batch.activeSeriesId) : null;
  if (isSeriesRunning(series)) {
    series.cancelled = true;
    for (const running of series.runningJobs ?? []) running.cancelled = true;
    series.wake?.();
  }
  const job = batch.activeJobId ? jobs.get(batch.activeJobId) : null;
  if (job && (job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.PROCESSING)) job.cancelled = true;
}

export function assertBatchEditable(batch) {
  if (isBatchBusy(batch)) {
    throw conflict('BATCH_BUSY', 'Files cannot be changed while a document is being processed.');
  }
}

export function addFile(batch, record) {
  batch.files.set(record.id, record);
  batch.totalBytes += record.size;
  batch.lastActivity = Date.now();
}

export async function removeFile(batch, fileId) {
  const record = batch.files.get(fileId);
  if (!record) throw notFound('That file is no longer part of this upload.');
  batch.files.delete(fileId);
  batch.totalBytes -= record.size;
  await Promise.all([record.path, record.thumbPath].filter(Boolean).map((p) => fs.rm(p, { force: true })));
  return record;
}

export async function deleteBatch(id) {
  const batch = batches.get(id);
  if (!batch) return false;
  batches.delete(id);
  for (const jobId of batch.jobIds) jobs.delete(jobId);
  for (const seriesId of batch.seriesIds) seriesById.delete(seriesId);
  await fs.rm(batch.dir, { recursive: true, force: true });
  return true;
}

/** A new run supersedes earlier ones: free their disk space now. */
function forgetEarlierRuns(batch) {
  for (const oldId of batch.jobIds) {
    const old = jobs.get(oldId);
    jobs.delete(oldId);
    if (old) fs.rm(old.dir, { recursive: true, force: true }).catch(() => {});
  }
  batch.jobIds = [];
  for (const oldId of batch.seriesIds) {
    const old = seriesById.get(oldId);
    seriesById.delete(oldId);
    if (old) fs.rm(old.dir, { recursive: true, force: true }).catch(() => {});
  }
  batch.seriesIds = [];
  batch.activeSeriesId = null;
}

/** `seriesId`: one document of a series; the other documents of the series are kept. */
export function createJob(batch, { fileIds, options, seriesId = null }) {
  if (!seriesId) forgetEarlierRuns(batch);
  const id = randomUUID();
  const job = {
    id,
    batchId: batch.id,
    dir: path.join(batch.dir, 'jobs', id),
    fileIds,
    options,
    status: JOB_STATUS.QUEUED,
    progress: { stage: 'Queued', completed: 0, total: fileIds.length, percent: 0 },
    error: null,
    output: null,
    pages: null,
    buildError: null,
    createdAt: Date.now(),
    finishedAt: null,
    downloadedAt: null,
    seriesId,
  };
  jobs.set(id, job);
  batch.jobIds.push(id);
  batch.activeJobId = id;
  return job;
}

/** Several PDFs, each processed on its own, in this order; their results are offered together as a ZIP. */
export function createSeries(batch, { fileIds, options }) {
  forgetEarlierRuns(batch);
  const id = randomUUID();
  const series = {
    id,
    batchId: batch.id,
    dir: path.join(batch.dir, 'series', id),
    options,
    status: SERIES_STATUS.PROCESSING,
    cancelled: false,
    current: -1,
    docs: fileIds.map((fileId) => ({ fileId, name: batch.files.get(fileId).name, relativePath: batch.files.get(fileId).relativePath, jobId: null, status: 'waiting', error: null, summary: null })),
    zip: null,
    createdAt: Date.now(),
    finishedAt: null,
  };
  seriesById.set(id, series);
  batch.seriesIds.push(id);
  batch.activeSeriesId = id;
  return series;
}

export function getSeries(id) {
  const series = seriesById.get(id);
  if (!series) throw notFound('This processing run has expired. Please process your files again.');
  const batch = batches.get(series.batchId);
  if (batch) batch.lastActivity = Date.now();
  return series;
}

export function getJob(id) {
  const job = jobs.get(id);
  if (!job) throw notFound('This processing job has expired. Please process your files again.');
  const batch = batches.get(job.batchId);
  if (batch) batch.lastActivity = Date.now();
  return job;
}

/**
 * Delete the generated PDF of a job (after the download grace period, or when
 * it is superseded). Enhanced pages stay until the batch expires or is reset,
 * so the user can still review them and regenerate.
 */
export async function discardJobOutput(job) {
  if (!job.output || job.output.deleted) return;
  job.output.deleted = true;
  await Promise.all([...new Set([job.output.path, ...job.output.versions.map((v) => v.path)])].map((p) => fs.rm(p, { force: true })));
}

/** Periodic cleanup: expire idle batches and downloaded outputs. */
export async function sweep(now = Date.now()) {
  const tasks = [];
  for (const job of jobs.values()) {
    const series = job.seriesId ? seriesById.get(job.seriesId) : null;
    if (isSeriesRunning(series)) continue; // its ZIP is still to be made from this output
    if (job.downloadedAt && now - job.downloadedAt >= config.cleanup.outputGraceMs) {
      tasks.push(discardJobOutput(job));
    }
  }
  for (const batch of batches.values()) {
    if (!isBatchBusy(batch) && now - batch.lastActivity >= config.cleanup.batchIdleMs) {
      tasks.push(deleteBatch(batch.id));
    }
  }
  await Promise.allSettled(tasks);
}

/** The folders this program creates in the temp root: one per batch (a UUID) and "website". */
const OWN_ENTRY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|website)$/i;

/**
 * Remove leftovers from a previous run (crash, restart) and create the temp root.
 * Only folders this program creates are removed: if TEMP_ROOT points to a folder that also
 * holds other files, those are never touched.
 */
export async function initTempRoot() {
  await fs.mkdir(config.tempRoot, { recursive: true });
  const entries = await fs.readdir(config.tempRoot, { withFileTypes: true });
  await Promise.all(entries.filter((e) => e.isDirectory() && OWN_ENTRY.test(e.name))
    .map((e) => fs.rm(path.join(config.tempRoot, e.name), { recursive: true, force: true, maxRetries: 3 })));
}

export async function deleteAllBatches() {
  await Promise.allSettled([...batches.keys()].map((id) => deleteBatch(id)));
}

// --- Serialisers: the only shapes the API ever exposes ---------------------

export function serializeFile(record) {
  return {
    id: record.id,
    name: record.name,
    relativePath: record.relativePath,
    size: record.size,
    kind: record.kind,
    type: record.type,
    sourceFormat: record.sourceFormat ?? record.type,
    pages: record.pages,
    width: record.width,
    height: record.height,
    orientation: record.orientation,
    warnings: record.warnings,
    hasThumbnail: Boolean(record.thumbPath),
  };
}

export function serializeBatch(batch) {
  const files = [...batch.files.values()];
  return {
    id: batch.id,
    fileCount: files.length,
    totalBytes: batch.totalBytes,
    totalPages: files.reduce((sum, f) => sum + f.pages, 0),
    busy: isBatchBusy(batch),
    files: files.map(serializeFile),
  };
}

function strategySummary(pages) {
  const counts = new Map();
  for (const p of pages) {
    const label = p.strategy?.label ?? 'Unknown';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => ({ label, count }));
}

/** Compression report without the list of pages (GET /api/jobs/:id/compression has it). */
function serializeCompression({ id, output: { compression, versions } }) {
  if (!compression) return null;
  const { pages, ...report } = compression;
  const dpis = pages.map((p) => p.dpi).filter(Boolean);
  return {
    ...report,
    resolution: dpis.length ? { min: Math.min(...dpis), max: Math.max(...dpis) } : null,
    methods: [...pages.reduce((counts, p) => counts.set(p.method, (counts.get(p.method) ?? 0) + 1), new Map())]
      .map(([method, count]) => ({ method, pages: count })).sort((a, b) => b.pages - a.pages),
    lossyPages: pages.filter((p) => !p.lossless).map((p) => p.page),
    versions: versions.map(({ path, ...v }) => ({ ...v, met: v.size < compression.target, downloadUrl: `/api/jobs/${id}/download?version=${v.id}` })),
  };
}

export function serializeJob(job) {
  return {
    id: job.id,
    batchId: job.batchId,
    mode: job.options?.enhancement === 'adaptive' ? 'adaptive' : 'direct',
    status: job.status,
    progress: job.progress,
    error: job.error,
    buildError: job.buildError ?? null,
    pageCount: job.pages?.length ?? null,
    pagesFailed: job.pages ? job.pages.filter((p) => p.error).length : null,
    edgesCleaned: job.pages ? job.pages.filter((p) => p.edges?.applied).length : null,
    stampsRemoved: job.pages ? job.pages.reduce((sum, p) => sum + (p.stamps?.removedCount ?? 0), 0) : null,
    stampsToReview: job.pages ? job.pages.reduce((sum, p) => sum + (p.stamps?.reviewCount ?? 0), 0) : null,
    noiseRemoved: job.pages ? job.pages.filter((p) => p.noise?.applied).length : null,
    strategySummary: job.pages ? strategySummary(job.pages) : null,
    output: job.output && !job.output.deleted
      ? { fileName: job.output.fileName, size: job.output.size, pages: job.output.pages, watermark: job.output.watermark ?? null, compression: serializeCompression(job), downloadUrl: `/api/jobs/${job.id}/download` }
      : null,
    watermark: watermarkOn(job.options),
    outputExpired: Boolean(job.output?.deleted),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}

const PAGE_METRICS = [
  'width', 'height', 'megapixels', 'paperLevel', 'inkLevel', 'inkContrast', 'faintestInkContrast', 'unevenness',
  'backgroundMin', 'backgroundMax', 'noise', 'strokeWidth', 'edgeWidth', 'inkCoverage', 'paperYellowness', 'paperSaturation',
];

export function serializePage(page) {
  const flags = page.classification?.flags ?? {};
  return {
    index: page.index,
    version: page.version ?? 1,
    label: page.sourcePage ? `${page.sourceName} · page ${page.sourcePage}` : page.sourceName,
    sourceName: page.sourceName,
    sourcePage: page.sourcePage,
    sourceType: page.source.type,
    width: page.width ?? null,
    height: page.height ?? null,
    density: page.density ?? null,
    limited: Boolean(page.limited),
    error: page.error ?? null,
    busy: Boolean(page.busy),
    requestedStrategy: page.requestedStrategy ?? 'auto',
    condition: page.classification
      ? { category: page.classification.category, label: page.classification.label, reasons: page.classification.reasons, flags: Object.keys(flags).filter((k) => flags[k]) }
      : null,
    strategy: page.strategy,
    quality: page.quality,
    metrics: page.metrics ? Object.fromEntries(PAGE_METRICS.map((k) => [k, page.metrics[k]])) : null,
    attempts: page.attempts ?? [],
    edgeCleaning: page.requestedEdgeCleaning ?? true,
    edges: page.edges ?? null,
    noiseRemoval: page.requestedNoiseRemoval ?? true,
    noise: page.noise ?? null,
    stampRemoval: page.requestedStampRemoval ?? true,
    stamps: page.stamps ?? null,
    watermarkAnyway: Boolean(page.watermarkAnyway),
    hasRegions: Boolean(page.files?.regions),
    hasCleaned: Boolean(page.files?.cleaned),
    hasNoiseRegions: Boolean(page.files?.noiseRegions),
    hasEnhanced: Boolean(page.files?.enhanced),
    hasStampRegions: Boolean(page.files?.stampRegions),
    hasStamped: Boolean(page.files?.stamped),
    hasPreview: Boolean(page.files),
  };
}

/** How far one document of a series is (0–1): in adaptive mode, analysis then building the PDF. */
function documentShare(series, doc) {
  if (doc.status !== 'processing') return ['completed', 'failed', 'cancelled'].includes(doc.status) ? 1 : 0;
  const job = doc.jobId ? jobs.get(doc.jobId) : null;
  const percent = job?.progress?.percent ?? 0;
  if (series.options?.enhancement !== 'adaptive') return percent / 100;
  return doc.phase === 'build' ? 0.7 + (0.3 * percent) / 100 : (0.7 * percent) / 100;
}

/** A series: every document with its own result and progress, the run's progress and the ZIP. */
export function serializeSeries(series) {
  const total = series.docs.length;
  const finished = series.docs.filter((d) => ['completed', 'failed', 'cancelled'].includes(d.status)).length;
  const active = series.docs.filter((d) => d.status === 'processing');
  const zipping = series.status === SERIES_STATUS.ZIPPING;
  // Every document counts with its own progress; the ZIP counts as one more step.
  const zipShare = zipping && series.zip?.total ? series.zip.written / series.zip.total : 0;
  const share = series.docs.reduce((sum, d) => sum + documentShare(series, d), 0);
  const percent = series.status === SERIES_STATUS.DONE ? 100 : Math.min(99, Math.floor((100 * (share + zipShare)) / (total + 1)));
  // Time left, from the documents finished so far (pages per second), once there is something to go by.
  const done = series.docs.filter((d) => d.status === 'completed' && d.finishedAt);
  let secondsLeft = null;
  if (series.status === SERIES_STATUS.PROCESSING && done.length && share > 0) {
    const elapsed = (Date.now() - series.createdAt) / 1000;
    secondsLeft = Math.round((elapsed / share) * (total - share));
  }
  return {
    id: series.id,
    batchId: series.batchId,
    kind: 'series',
    mode: series.options?.enhancement === 'adaptive' ? 'adaptive' : 'direct',
    status: series.status,
    limits: series.limits ?? null,
    progress: {
      percent,
      current: series.current + 1,
      total,
      finished,
      running: active.length,
      secondsLeft,
      message: zipping ? 'Making the ZIP of all results'
        : active.length && series.status === SERIES_STATUS.PROCESSING
          ? `${finished} of ${total} done · processing ${active.map((d) => d.name).join(', ')}`
          : null,
    },
    counts: {
      documents: total,
      completed: series.docs.filter((d) => d.status === 'completed').length,
      failed: series.docs.filter((d) => d.status === 'failed').length,
      cancelled: series.docs.filter((d) => d.status === 'cancelled').length,
    },
    documents: series.docs.map((d) => {
      const job = d.jobId ? jobs.get(d.jobId) : null;
      return {
        fileId: d.fileId,
        name: d.name,
        status: d.status,
        error: d.error,
        summary: d.summary,
        progress: d.status === 'processing' ? { percent: Math.floor(100 * documentShare(series, d)), message: (d.jobId ? jobs.get(d.jobId)?.progress?.message : null) ?? 'Starting' } : null,
        seconds: d.startedAt ? Math.round(((d.finishedAt ?? Date.now()) - d.startedAt) / 1000) : null,
        job: job && d.status === 'completed' ? serializeJob(job) : null,
      };
    }),
    zip: series.zip ? {
      status: series.zip.status, fileName: series.zip.fileName ?? null, size: series.zip.size ?? null, files: series.zip.files ?? null, error: series.zip.error ?? null,
      downloadUrl: series.zip.status === 'ready' ? `/api/series/${series.id}/zip` : null,
    } : null,
    createdAt: series.createdAt,
    finishedAt: series.finishedAt,
  };
}
