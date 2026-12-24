import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JOB_STATUS, SERIES_STATUS, createJob, getBatch } from './batchStore.js';
import { buildJob, executeJob } from './jobRunner.js';
import { taskPriority } from './workerPool.js';
import { sha256File } from './fileInspector.js';
import { writeZip, verifyZip } from '../website/zip.js';
import { sanitizeFileName } from '../utils/format.js';
import { config } from '../config.js';

/**
 * Several PDFs uploaded together: each one is processed on its own, one after the other,
 * exactly as a single PDF is (the same pipeline, options, watermark, compression and A/B/C
 * versions). In adaptive mode the pages of each PDF are analysed and enhanced, then its PDF is
 * generated at once with the automatic choices: there is no page-by-page review in a series.
 * When all are done, one ZIP holds the recommended version of every document, the
 * original-quality version beside every document whose recommended version is not lossless,
 * and report.csv. A document that failed is never put in the ZIP; the report says why.
 */

const LOSSLESS = new Set(['original', 'lossless']);
const VERSION_TEXT = {
  original: 'A. Original quality (lossless)',
  lossless: 'B. Lossless optimized (lossless)',
  checked: 'C. Quality-controlled compressed (lossy, quality-checked)',
};

/** What a finished document is, for the page and the report. */
function summarize(job) {
  const out = job.output;
  const recommended = out.versions.find((v) => v.recommended) ?? null;
  const original = out.versions.find((v) => v.id === 'original') ?? null;
  return {
    fileName: out.fileName,
    size: out.size,
    pages: out.pages,
    version: recommended?.id ?? null,
    versionText: recommended ? VERSION_TEXT[recommended.id] : 'The PDF as generated (lossless: nothing was compressed)',
    lossless: recommended ? LOSSLESS.has(recommended.id) : true,
    belowLimit: out.compression ? out.compression.met !== false : null,
    originalQuality: recommended && !LOSSLESS.has(recommended.id) && original ? { fileName: original.fileName, size: original.size } : null,
    pagesFailed: job.pages ? job.pages.filter((p) => p.error).length : 0,
    watermark: out.watermark ?? null,
  };
}

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s;
};

/** One name per file in the ZIP: the same name twice gets a number. */
function namer() {
  const used = new Set();
  return (name) => {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${stem} (${n})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

/** The folder the PDFs were chosen from, if they all came from one; else a general name. */
function zipBaseName(series) {
  const folders = new Set(series.docs.map((d) => (d.relativePath?.includes('/') ? d.relativePath.split('/')[0] : null)));
  const folder = folders.size === 1 ? [...folders][0] : null;
  const date = new Date().toISOString().slice(0, 10);
  return `${sanitizeFileName(folder ?? 'CICT', 'CICT')}_formatted_PDFs_${date}`;
}

async function makeZip(series, jobsOf) {
  const base = zipBaseName(series);
  const top = base;
  const name = namer();
  const entries = [];
  const rows = [['Document', 'Status', 'File in ZIP', 'Version', 'Lossless', 'Below 50 MB', 'Pages', 'Size (bytes)', 'SHA-256', 'Original-quality file in ZIP', 'Note']];
  for (const doc of series.docs) {
    const job = jobsOf(doc);
    if (doc.status !== 'completed' || !job?.output || job.output.deleted) {
      const why = doc.status === 'completed' ? 'The result was removed from the server before the ZIP was made' : doc.error ?? (doc.status === 'cancelled' ? 'Cancelled' : 'Not processed');
      rows.push([doc.name, doc.status === 'cancelled' ? 'Cancelled' : 'Not included: failed', '', '', '', '', '', '', '', '', why]);
      continue;
    }
    const s = doc.summary;
    const main = { name: `${top}/${name(s.fileName)}`, file: job.output.path, size: job.output.size };
    main.sha256 = await sha256File(main.file);
    entries.push(main);
    let originalName = '';
    if (s.originalQuality) {
      const version = job.output.versions.find((v) => v.id === 'original');
      const extra = { name: `${top}/original-quality/${name(version.fileName)}`, file: version.path, size: version.size };
      extra.sha256 = await sha256File(extra.file);
      entries.push(extra);
      originalName = extra.name.slice(top.length + 1);
    }
    const notes = [];
    if (s.pagesFailed) notes.push(`${s.pagesFailed} page(s) could not be enhanced and were kept as they were`);
    if (s.belowLimit === false) notes.push('Not below 50 MB without losing quality: kept larger rather than degraded');
    rows.push([doc.name, 'Included', main.name.slice(top.length + 1), s.versionText, s.lossless ? 'Yes' : 'No', s.belowLimit === null ? '' : s.belowLimit ? 'Yes' : 'No', s.pages, s.size, main.sha256, originalName, notes.join('; ')]);
  }
  if (!entries.length) throw Object.assign(new Error('No document could be processed, so there is no ZIP.'), { userFacing: true });
  const report = `\ufeff${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
  const reportName = `${top}/report.csv`;
  await fs.mkdir(series.dir, { recursive: true });
  const file = path.join(series.dir, 'results.zip');
  series.zip = { status: 'building', written: 0, total: entries.reduce((n, e) => n + e.size, 0), fileName: `${base}.zip` };
  const { size } = await writeZip(file, entries, [{ name: reportName, data: report }], {
    onProgress: (written, total) => Object.assign(series.zip, { written, total }),
  });
  await verifyZip(file, new Map(entries.map((e) => [e.name, e.sha256])), [reportName]);
  Object.assign(series.zip, { status: 'ready', file, size, files: entries.length });
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/**
 * How much memory and disk one document is expected to need while it is processed, from its
 * pages and size (measured on real scanned books: the finished PDF is held in memory while it
 * is assembled, watermarked and compressed, and its pages are kept on disk until it is built).
 */
export function estimateDocument(file, adaptive) {
  const pages = file.pages ?? 1;
  return adaptive
    ? { memory: 300 * MB + pages * 6 * MB + file.size * 2, disk: pages * 6 * MB + file.size * 3 }
    : { memory: 200 * MB + file.size * 3, disk: file.size * 3 };
}

/**
 * How many documents may be processed at the same time, and the memory they may share.
 * SERIES_DOCUMENTS sets the number (0 = automatic: 3, or fewer on a small computer).
 */
export function seriesLimits({ totalMemory = os.totalmem(), freeMemory = os.freemem(), cpus = os.cpus().length } = {}) {
  const budget = Math.max(1.5 * GB, Math.min(totalMemory * 0.5, freeMemory - 1.5 * GB));
  const automatic = Math.max(1, Math.min(3, Math.floor(cpus / 4), Math.floor(budget / (1.2 * GB))));
  return { documents: config.series?.documents || automatic, memory: budget };
}

async function freeDisk(dir) {
  try {
    const s = await fs.statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity; // unknown: not a reason to refuse
  }
}

/** Process one document of a series: its own job, exactly as a single PDF. */
async function processDocument(series, batch, doc, logger, jobsById) {
  const job = createJob(batch, { fileIds: [doc.fileId], options: series.options, seriesId: series.id });
  job.lean = true; // no page review follows: the workers skip the files only the review shows
  jobsById.set(job.id, job);
  series.runningJobs.add(job);
  doc.jobId = job.id;
  doc.status = 'processing';
  doc.phase = 'analyse';
  doc.startedAt = Date.now();
  try {
    // Bulk work comes after work for PDFs and images processed on their own (see taskPriority).
    await taskPriority.run(0, () => executeJob(job, batch, logger));
    if (job.status === JOB_STATUS.REVIEW && !series.cancelled) {
      doc.phase = 'build';
      await taskPriority.run(0, () => buildJob(job, batch, logger));
      // buildJob leaves a failed build in review, with the reason.
      if (job.status === JOB_STATUS.REVIEW) {
        job.status = JOB_STATUS.FAILED;
        job.error = job.buildError;
      }
    }
    if (series.cancelled && job.status !== JOB_STATUS.COMPLETED) {
      doc.status = 'cancelled';
    } else if (job.status === JOB_STATUS.COMPLETED && job.output) {
      doc.summary = summarize(job);
      doc.status = 'completed';
    } else {
      doc.status = 'failed';
      doc.error = job.error?.message ?? 'The document could not be processed.';
    }
  } catch (err) {
    // Whatever happens to one document, the others go on.
    logger.error(`[series ${series.id}] document ${doc.name} failed:`, err);
    doc.status = 'failed';
    doc.error = 'The document could not be processed.';
  } finally {
    series.runningJobs.delete(job);
    doc.finishedAt = Date.now();
    // The pictures of the pages are needed only for a page-by-page review, which a series does not
    // offer: they are removed at once, so that many documents fit on the disk. (The finished PDF
    // and its versions are kept; pictures of its pages are made from the PDF itself.)
    await fs.rm(path.join(job.dir, 'pages'), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Run a series in the background; the request that started it has already returned.
 * Several documents are processed at the same time (each one's pages share the page workers):
 * the next one in the list starts as soon as one is finished, as long as the number of documents
 * and the memory they are expected to need stay within the limits (seriesLimits). A document
 * too large to share is processed alone; one that cannot fit on the disk fails with that reason.
 */
export async function runSeries(series, logger = console, { getJobById, limits = seriesLimits() } = {}) {
  const batch = getBatch(series.batchId);
  const jobsById = new Map();
  const adaptive = series.options?.enhancement === 'adaptive';
  series.runningJobs = new Set();
  series.limits = { documents: limits.documents, memoryGB: Math.round((limits.memory / GB) * 10) / 10 };
  try {
    const waiting = series.docs.map((doc, index) => ({ doc, index, need: estimateDocument(batch.files.get(doc.fileId), adaptive) }));
    // The largest first: the long ones start early and the short ones fill the gaps, so the whole
    // series ends sooner. Results and the ZIP keep the order the PDFs were given in.
    waiting.sort((x, y) => y.need.memory - x.need.memory || x.index - y.index);
    const running = new Map(); // doc → its estimate
    await new Promise((resolve) => {
      let checking = false;
      const pump = async () => {
        if (checking) return;
        checking = true;
        try {
          while (waiting.length && !series.cancelled && running.size < limits.documents) {
            // The first waiting document that fits: one that must wait for room does not hold up
            // smaller ones behind it.
            const inUse = [...running.values()].reduce((sum, need) => sum + need.memory, 0);
            const diskInUse = [...running.values()].reduce((sum, need) => sum + need.disk, 0);
            const disk = await freeDisk(config.tempRoot);
            const fits = (w) => (!running.size || inUse + w.need.memory <= limits.memory) && disk - diskInUse >= w.need.disk + 500 * MB;
            const at = waiting.findIndex(fits);
            if (at < 0) {
              if (running.size) break; // room comes back when a running document finishes
              const next = waiting.shift(); // nothing runs and it still does not fit: only the disk can be short
              next.doc.status = 'failed';
              next.doc.error = `Not enough free disk space to process this PDF (about ${Math.ceil(next.need.disk / GB)} GB needed, ${Math.floor(Math.max(0, disk) / GB)} GB free in the temporary folder).`;
              continue;
            }
            const [next] = waiting.splice(at, 1);
            running.set(next.doc, next.need);
            series.current = next.index;
            processDocument(series, batch, next.doc, logger, jobsById).finally(() => {
              running.delete(next.doc);
              pump();
            });
          }
          if (series.cancelled) for (const w of waiting.splice(0)) w.doc.status = 'cancelled';
          if (!waiting.length && !running.size) resolve();
        } finally {
          checking = false;
        }
      };
      series.wake = pump; // a cancellation is noticed at once
      pump();
    });
    series.wake = null;
    if (series.cancelled) {
      series.status = SERIES_STATUS.CANCELLED;
      return;
    }
    series.status = SERIES_STATUS.ZIPPING;
    try {
      await makeZip(series, (doc) => (doc.jobId ? jobsById.get(doc.jobId) ?? getJobById?.(doc.jobId) : null));
      series.status = SERIES_STATUS.DONE;
    } catch (err) {
      if (!err.userFacing) logger.error(`[series ${series.id}] ZIP failed:`, err);
      series.zip = { ...(series.zip ?? {}), status: 'failed', error: err.userFacing ? err.message : 'The ZIP could not be made. The documents can still be downloaded one by one.' };
      series.status = series.docs.some((d) => d.status === 'completed') ? SERIES_STATUS.DONE : SERIES_STATUS.FAILED;
    }
  } catch (err) {
    logger.error(`[series ${series.id}] failed:`, err);
    series.status = SERIES_STATUS.FAILED;
    series.error = { code: 'PROCESSING_FAILED', message: 'The documents could not be processed. Please try again.' };
  } finally {
    series.finishedAt = Date.now();
  }
}
