import { api, ApiError } from './api.js';
import { naturalCompare } from './utils/format.js';
import { screenSelection } from './utils/validation.js';

const UPLOAD_CONCURRENCY = 3;
const POLL_INTERVAL_MS = 600;
const MAX_POLL_FAILURES = 8;

let nextKey = 1;

/** Server messages already quote the file name; client-side ones do not. */
const describe = (r) => (r.reason.includes(`"${r.name}"`) ? r.reason : `${r.name}: ${r.reason}`);

/**
 * Application state and actions. Components read from the store and listen to:
 *   'items'   the file list changed structurally (add / remove / reorder / reset)
 *   'item'    one item's upload status or progress changed (detail: item)
 *   'job'     processing state changed
 *   'pages'   the enhanced pages under review changed (detail: index or undefined for all)
 *   'notice'  something to tell the user (detail: { type, title, items })
 */
class Store extends EventTarget {
  constructor() {
    super();
    this.items = [];
    this.batchId = null;
    this.batchPromise = null;
    this.limits = {};
    this.strategies = []; // per-page override choices, from /api/config
    this.job = null;
    this.processing = false; // analysing, or generating the PDF in direct mode
    this.building = false;   // generating the PDF from reviewed pages
    this.pages = [];         // enhanced pages awaiting review (adaptive mode)
    this.activeUploads = 0;
    this.generation = 0; // bumped on reset so late callbacks from old uploads are ignored
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  notify(type, title, items = []) {
    this.emit('notice', { type, title, items });
  }

  // ---------- derived state ----------
  get readyItems() { return this.items.filter((i) => i.status === 'ready'); }
  get isUploading() { return this.items.some((i) => i.status === 'queued' || i.status === 'uploading'); }
  get totalPages() { return this.readyItems.reduce((n, i) => n + (i.pages || 0), 0); }
  get totalBytes() { return this.items.reduce((n, i) => n + i.size, 0); }
  get inputKind() { return this.items[0]?.kind ?? null; }
  /** Several PDFs: each is processed on its own, one after the other (a series). */
  get isSeries() { return this.inputKind === 'pdf' && this.items.length > 1; }
  get locked() { return this.processing || this.building; }
  get inReview() { return this.pages.length > 0 && this.job?.mode === 'adaptive'; }

  // ---------- batch ----------
  async ensureBatch() {
    if (this.batchId) return this.batchId;
    if (!this.batchPromise) {
      const generation = this.generation;
      this.batchPromise = api.createBatch().then((batch) => {
        if (generation === this.generation) this.batchId = batch.id;
        return batch.id;
      }).finally(() => { this.batchPromise = null; });
    }
    return this.batchPromise;
  }

  // ---------- adding files ----------
  /** entries: [{ file, relativePath }] in the order they should appear. */
  addEntries(entries, { fromFolder = false } = {}) {
    if (this.locked) {
      this.notify('warning', 'Please wait until processing has finished before adding files.');
      return;
    }
    if (entries.length === 0) {
      this.notify('warning', fromFolder ? 'The selected folder is empty.' : 'No files were selected.');
      return;
    }
    const { accepted, rejected, skipped } = screenSelection(entries, this.items, this.limits, { fromFolder });
    const group = { total: accepted.length, pending: accepted.length, added: 0, rejected: [...rejected], skipped };

    if (fromFolder && accepted.length === 0 && rejected.length === 0) {
      this.notify('warning', 'No JPG, JPEG, PNG, TIF/TIFF or PDF files were found in the selected folder.', skipped.slice(0, 50));
      return;
    }

    const newItems = accepted.map((c) => ({
      key: `f${nextKey++}`,
      file: c.file,
      name: c.file.name,
      relativePath: c.relativePath || c.file.name,
      size: c.file.size,
      kind: c.kind,
      signature: c.signature,
      status: 'queued',
      progress: 0,
      serverId: null,
      pages: c.kind === 'image' ? 1 : null,
      group,
    }));
    if (newItems.length) {
      this.items.push(...newItems);
      this.invalidateJob();
      this.emit('items');
    }
    if (group.pending === 0) this.finishGroup(group);
    this.pump();
  }

  /** Start queued uploads up to the concurrency limit. */
  pump() {
    while (this.activeUploads < UPLOAD_CONCURRENCY) {
      const item = this.items.find((i) => i.status === 'queued');
      if (!item) return;
      this.upload(item);
    }
  }

  async upload(item) {
    const generation = this.generation;
    item.status = 'uploading';
    this.activeUploads += 1;
    this.emit('item', item);
    try {
      const batchId = await this.ensureBatch();
      if (generation !== this.generation || item.removed) throw new ApiError(0, 'ABORTED', 'cancelled');
      const { promise, abort } = api.uploadFile(batchId, item.file, item.relativePath, (fraction) => {
        item.progress = fraction;
        this.emit('item', item);
      });
      item.abort = abort;
      const { file } = await promise;
      if (generation !== this.generation) return;
      Object.assign(item, {
        status: 'ready',
        progress: 1,
        serverId: file.id,
        pages: file.pages,
        width: file.width,
        height: file.height,
        orientation: file.orientation,
        warnings: file.warnings || [],
        hasThumbnail: file.hasThumbnail,
        abort: null,
        file: null, // release the browser's reference to the file data
      });
      item.group.added += 1;
      if (item.warnings.length) this.notify('warning', item.name, item.warnings);
      this.emit('item', item);
      this.emit('items');
    } catch (err) {
      if (generation !== this.generation) return;
      if (err.code === 'ABORTED') return;
      if (err.status === 404 && err.code === 'NOT_FOUND') {
        this.handleExpiredBatch();
        return;
      }
      item.group.rejected.push({ name: item.name, reason: err.message, duplicate: err.code === 'DUPLICATE_FILE' });
      this.dropItem(item);
    } finally {
      if (generation === this.generation) {
        this.activeUploads -= 1;
        item.group.pending -= 1;
        if (item.group.pending === 0) this.finishGroup(item.group);
        this.pump();
      }
    }
  }

  /** One summary notice per selection, once all its uploads have settled. */
  finishGroup(group) {
    const duplicates = group.rejected.filter((r) => r.duplicate);
    const errors = group.rejected.filter((r) => !r.duplicate);
    if (errors.length) {
      this.notify('error', errors.length === 1 ? '1 file could not be added' : `${errors.length} files could not be added`,
        errors.map(describe));
    }
    if (duplicates.length) {
      this.notify('warning', duplicates.length === 1 ? '1 duplicate file was skipped' : `${duplicates.length} duplicate files were skipped`,
        duplicates.map(describe));
    }
    if (group.skipped.length) {
      this.notify('info', `${group.skipped.length} file(s) in the folder were ignored because they are not PDF, JPG, PNG or TIFF.`, group.skipped.slice(0, 50));
    }
    if (group.added > 0 && group.total > 1 && !errors.length) {
      this.notify('success', `${group.added} files uploaded successfully.`);
    }
  }

  dropItem(item) {
    const index = this.items.indexOf(item);
    if (index >= 0) this.items.splice(index, 1);
    this.emit('items');
  }

  handleExpiredBatch() {
    this.clearLocal();
    this.notify('error', 'Your upload session expired because it was inactive for too long. Please upload your files again.');
  }

  // ---------- removing / reordering ----------
  async removeItem(key) {
    if (this.locked) return;
    const index = this.items.findIndex((i) => i.key === key);
    if (index < 0) return;
    const item = this.items[index];
    item.removed = true;
    item.abort?.();
    this.items.splice(index, 1);
    this.invalidateJob();
    this.emit('items');
    if (item.status === 'ready' && item.serverId && this.batchId) {
      try {
        await api.removeFile(this.batchId, item.serverId);
      } catch (err) {
        if (err.status === 404) return; // already gone: fine
        this.items.splice(Math.min(index, this.items.length), 0, item);
        item.removed = false;
        this.emit('items');
        this.notify('error', `"${item.name}" could not be removed.`, [err.message]);
      }
    }
  }

  moveTo(key, targetIndex) {
    if (this.locked) return;
    const from = this.items.findIndex((i) => i.key === key);
    if (from < 0) return;
    const to = Math.max(0, Math.min(this.items.length - 1, targetIndex));
    if (from === to) return;
    const [item] = this.items.splice(from, 1);
    this.items.splice(to, 0, item);
    this.invalidateJob();
    this.emit('items');
  }

  move(key, delta) {
    const from = this.items.findIndex((i) => i.key === key);
    if (from >= 0) this.moveTo(key, from + delta);
  }

  sortByName() {
    if (this.locked) return;
    this.items.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));
    this.invalidateJob();
    this.emit('items');
  }

  reverse() {
    if (this.locked) return;
    this.items.reverse();
    this.invalidateJob();
    this.emit('items');
  }

  // ---------- reset ----------
  clearLocal() {
    this.generation += 1;
    for (const item of this.items) item.abort?.();
    this.items = [];
    this.batchId = null;
    this.batchPromise = null;
    this.activeUploads = 0;
    this.job = null;
    this.processing = false;
    this.building = false;
    this.pages = [];
    this.emit('items');
    this.emit('job');
    this.emit('pages');
  }

  async reset() {
    const batchId = this.batchId;
    this.clearLocal();
    if (batchId) {
      try {
        await api.resetBatch(batchId);
      } catch (err) {
        if (err.status !== 404) this.notify('warning', 'The files were cleared here, but the server could not be reached to delete them. They will be removed automatically later.');
      }
    }
  }

  // ---------- processing ----------
  /** A finished result no longer matches once the file list changes. */
  invalidateJob() {
    if (this.job && !this.locked) {
      this.job = null;
      this.pages = [];
      this.emit('job');
      this.emit('pages');
    }
  }

  /**
   * A setting that only affects PDF assembly changed (e.g. page size): the
   * reviewed pages stay valid, but an already generated PDF no longer matches.
   */
  invalidateOutput() {
    if (this.inReview && !this.locked) {
      if (this.job.status === 'completed') {
        this.job = { ...this.job, status: 'review', output: null };
        this.emit('job');
      }
      return;
    }
    this.invalidateJob();
  }

  async process(options) {
    if (this.processing) return; // guard against double clicks
    if (this.items.length === 0) {
      this.notify('error', 'Please upload at least one PDF or image first.');
      return;
    }
    if (this.isUploading) {
      this.notify('warning', 'Please wait for all uploads to finish.');
      return;
    }
    if (this.isSeries) {
      await this.processSeries(options);
      return;
    }
    this.processing = true;
    this.pages = [];
    this.job = { status: 'queued', mode: options.enhancement === 'adaptive' ? 'adaptive' : 'direct', progress: { percent: 0, message: 'Sending request…' } };
    this.emit('job');
    this.emit('pages');

    const generation = this.generation;
    let jobId;
    try {
      const order = this.items.map((i) => i.serverId);
      const job = await api.startJob(this.batchId, order, options);
      jobId = job.id;
      this.job = job;
    } catch (err) {
      if (err.code === 'ALREADY_PROCESSING' && err.details?.jobId) {
        jobId = err.details.jobId; // follow the job that is already running
      } else {
        if (generation !== this.generation) return;
        if (err.status === 404 && err.code === 'NOT_FOUND') {
          this.handleExpiredBatch();
          return;
        }
        this.processing = false;
        this.job = { status: 'failed', error: { message: err.message } };
        this.emit('job');
        return;
      }
    }
    this.emit('job');
    const job = await this.poll(jobId, generation);
    if (generation !== this.generation) return;
    if (job?.status === 'review') await this.loadPages(jobId, generation);
    this.processing = false;
    this.emit('job');
  }

  /** Several PDFs: start the series and follow it until every document is done and the ZIP is made. */
  async processSeries(options) {
    this.processing = true;
    this.pages = [];
    this.stopRequested = false;
    const mode = options.enhancement === 'adaptive' ? 'adaptive' : 'direct';
    this.job = { kind: 'series', status: 'processing', mode, progress: { percent: 0, message: 'Sending request…' }, documents: [] };
    this.emit('job');
    this.emit('pages');
    const generation = this.generation;
    let id;
    try {
      const series = await api.startSeries(this.batchId, this.items.map((i) => i.serverId), options);
      id = series.id;
      this.job = this.stopRequested ? { ...series, stopping: true } : series;
    } catch (err) {
      if (generation !== this.generation) return;
      if (err.status === 404 && err.code === 'NOT_FOUND') {
        this.handleExpiredBatch();
        return;
      }
      this.processing = false;
      this.job = { kind: 'series', status: 'failed', mode, error: { message: err.message }, documents: [] };
      this.emit('job');
      return;
    }
    this.emit('job');
    if (this.stopRequested) await this.stopSeries(); // Stop was pressed before the run had started
    let failures = 0;
    while (generation === this.generation) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      if (generation !== this.generation) return;
      try {
        const series = await api.getSeries(id);
        failures = 0;
        this.job = series;
        if (!['processing', 'zipping'].includes(series.status)) break;
        this.emit('job');
      } catch (err) {
        failures += 1;
        if (err.status === 404 || failures >= MAX_POLL_FAILURES) {
          this.job = { ...this.job, status: 'failed', error: { message: err.status === 404 ? err.message : 'Lost contact with the server while processing. Please try again.' } };
          break;
        }
      }
    }
    if (generation !== this.generation) return;
    this.processing = false;
    this.emit('job');
  }

  /** Stop a series after the document being processed now; the finished documents stay. */
  async stopSeries() {
    if (this.job?.kind !== 'series' || !this.processing) return;
    this.stopRequested = true;
    if (!this.job.id) return; // sent as soon as the run has started
    try {
      this.job = await api.cancelSeries(this.job.id);
      this.emit('job');
    } catch (err) {
      this.notify('error', 'The run could not be stopped.', [err.message]);
    }
  }

  /** Poll until the job settles (completed, failed, or waiting for review). Returns the last job, or null. */
  async poll(jobId, generation) {
    let failures = 0;
    while (generation === this.generation) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      if (generation !== this.generation) return null;
      try {
        const job = await api.getJob(jobId);
        failures = 0;
        this.job = job;
        if (job.status === 'completed' || job.status === 'failed' || job.status === 'review') return job;
        this.emit('job');
      } catch (err) {
        failures += 1;
        if (err.status === 404 || failures >= MAX_POLL_FAILURES) {
          this.job = { ...this.job, status: 'failed', error: { message: err.status === 404 ? err.message : 'Lost contact with the server while processing. Please try again.' } };
          return this.job;
        }
      }
    }
    return null;
  }

  async loadPages(jobId, generation) {
    try {
      const { pages } = await api.getPages(jobId);
      if (generation !== this.generation) return;
      this.pages = pages;
      this.emit('pages');
    } catch (err) {
      if (generation !== this.generation) return;
      this.job = { ...this.job, status: 'failed', error: { message: `The enhanced pages could not be loaded: ${err.message}` } };
    }
  }

  // ---------- review (adaptive mode) ----------
  /** Re-process one page: { strategy? ('auto', a strategy id, 'original'), edgeCleaning? (true/false), noiseRemoval? (true/false), stampRemoval? (true/false), stamp? ({ id, action: 'remove' | 'keep' | 'auto' }) }. */
  async overridePage(index, choice) {
    const page = this.pages[index];
    if (!page || page.busy || this.locked) return;
    const generation = this.generation;
    this.pages[index] = { ...page, busy: true };
    this.emit('pages', index);
    try {
      const res = await api.reprocessPage(this.job.id, index, choice);
      if (generation !== this.generation) return;
      this.pages[index] = res.page;
      this.job = res.job;
      this.emit('job');
    } catch (err) {
      if (generation !== this.generation) return;
      this.pages[index] = { ...page, busy: false };
      this.notify('error', `Page ${index + 1} could not be re-processed.`, [err.message]);
    }
    this.emit('pages', index);
  }

  /** 'anyway': put the watermark over a page that has no free space at the bottom; 'auto': protect the page again. */
  async placeWatermark(index, place) {
    const page = this.pages[index];
    if (!page || page.busy || this.locked) return;
    const generation = this.generation;
    try {
      const res = await api.placeWatermark(this.job.id, index, place);
      if (generation !== this.generation) return;
      this.pages[index] = res.page;
      this.job = res.job;
      this.emit('job');
      this.emit('pages', index);
    } catch (err) {
      if (generation === this.generation) this.notify('error', `The watermark of page ${index + 1} could not be changed.`, [err.message]);
    }
  }

  /** Generate the PDF; `watermark`: with or without it. */
  async buildPdf(pageSize, watermark) {
    if (this.locked || !this.inReview) return;
    if (this.pages.some((p) => p.busy)) {
      this.notify('warning', 'Please wait until page re-processing has finished.');
      return;
    }
    const generation = this.generation;
    this.building = true;
    this.job = { ...this.job, status: 'queued', buildError: null, output: null, progress: { percent: 0, message: 'Preparing the PDF…' } };
    this.emit('job');
    try {
      this.job = await api.buildPdf(this.job.id, pageSize, watermark);
      this.emit('job');
      const job = await this.poll(this.job.id, generation);
      if (generation !== this.generation) return;
      if (job?.status === 'review' && job.buildError) this.notify('error', 'The PDF could not be generated.', [job.buildError]);
    } catch (err) {
      if (generation !== this.generation) return;
      if (err.code === 'STALE_JOB') {
        this.building = false;
        this.invalidateJob();
        this.notify('error', err.message);
        return;
      }
      this.job = { ...this.job, status: 'review' };
      this.notify('error', 'The PDF could not be generated.', [err.message]);
    }
    this.building = false;
    this.emit('job');
  }
}

export const store = new Store();
