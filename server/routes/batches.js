import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import * as store from '../services/batchStore.js';
import { inspectUpload, sha256File } from '../services/fileInspector.js';
import { executeJob } from '../services/jobRunner.js';
import { runSeries } from '../services/seriesRunner.js';
import { parseOptions } from '../pipeline/options.js';
import { FILE_KINDS, extensionOf } from '../utils/fileTypes.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { sanitizeFileName } from '../utils/format.js';

const router = Router();

/** Load the batch named in the URL before multer starts writing to disk. */
function loadBatch(req, res, next) {
  try {
    req.batch = store.getBatch(req.params.batchId);
    next();
  } catch (err) {
    next(err);
  }
}

function rejectIfFull(req, res, next) {
  try {
    store.assertBatchEditable(req.batch);
    if (req.batch.files.size >= config.limits.maxFilesPerBatch) {
      throw badRequest('TOO_MANY_FILES', `A maximum of ${config.limits.maxFilesPerBatch} files can be processed at once.`);
    }
    next();
  } catch (err) {
    next(err);
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(req.batch.dir, 'uploads')),
    filename: (req, file, cb) => cb(null, `${randomUUID()}${extensionOf(file.originalname)}`),
  }),
  limits: { files: 1, fields: 10 }, // no file-size limit
});

/** Prefer the explicit UTF-8 `fileName` field (Tamil names survive); multer decodes headers as latin1. */
function displayNameOf(req) {
  const explicit = typeof req.body?.fileName === 'string' ? req.body.fileName : '';
  const fallback = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  return sanitizeFileName(explicit || fallback, 'file');
}

function relativePathOf(req, name) {
  const raw = typeof req.body?.relativePath === 'string' ? req.body.relativePath : '';
  const parts = raw.split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..').map((p) => sanitizeFileName(p, '_'));
  return parts.length ? parts.join('/') : name;
}

/** Enforce "PDFs (each processed on its own), or any number of images": never both. */
function assertCompatible(batch, kind, name) {
  const existing = [...batch.files.values()];
  if (existing.length === 0) return;
  const hasPdf = existing.some((f) => f.kind === FILE_KINDS.PDF);
  if (hasPdf && kind !== FILE_KINDS.PDF) {
    throw conflict('MIXED_INPUT', `"${name}" was not added. Images cannot be combined with PDFs. Remove the PDFs first, or reset.`);
  }
  if (!hasPdf && kind === FILE_KINDS.PDF) {
    throw conflict('MIXED_INPUT', `"${name}" was not added. PDFs cannot be combined with images. Remove the images first, or reset.`);
  }
}

router.post('/', async (req, res, next) => {
  try {
    const batch = await store.createBatch();
    res.status(201).json(store.serializeBatch(batch));
  } catch (err) {
    next(err);
  }
});

router.get('/:batchId', loadBatch, (req, res) => {
  res.json(store.serializeBatch(req.batch));
});

/** Reset: remove every file in the batch (cancelling any running job). */
router.delete('/:batchId', async (req, res, next) => {
  try {
    const batch = store.getBatch(req.params.batchId);
    store.cancelBatchWork(batch);
    await store.deleteBatch(batch.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.post('/:batchId/files', loadBatch, rejectIfFull, upload.single('file'), async (req, res, next) => {
  const batch = req.batch;
  const file = req.file;
  if (!file) {
    next(badRequest('NO_FILE', 'No file was received. Please choose a file to upload.'));
    return;
  }
  const id = randomUUID();
  const thumbPath = path.join(batch.dir, 'thumbs', `${id}.jpg`);
  const discard = () => Promise.all([fs.rm(file.path, { force: true }), fs.rm(`${file.path}.png`, { force: true }), fs.rm(thumbPath, { force: true })]);

  try {
    const name = displayNameOf(req);
    const relativePath = relativePathOf(req, name);
    const info = await inspectUpload({ filePath: file.path, displayName: name, size: file.size, thumbPath });
    const hash = await sha256File(file.path);
    // A TIFF goes on as its lossless PNG working copy; the duplicate check uses the uploaded bytes.
    const { workingPath, ...details } = info;
    if (workingPath) await fs.rm(file.path, { force: true });

    // Everything below is synchronous, so concurrent uploads cannot race past these checks.
    if (!store.isBatchBusy(batch) && batch.files.size >= config.limits.maxFilesPerBatch) {
      throw badRequest('TOO_MANY_FILES', `A maximum of ${config.limits.maxFilesPerBatch} files can be processed at once.`);
    }
    store.assertBatchEditable(batch);
    assertCompatible(batch, info.kind, name);
    const duplicate = [...batch.files.values()].find((f) => f.hash === hash);
    if (duplicate) {
      throw conflict('DUPLICATE_FILE', `"${name}" is identical to "${duplicate.name}", which is already uploaded. It was skipped.`, { duplicateOf: duplicate.id });
    }

    const record = {
      id,
      name,
      relativePath,
      size: file.size,
      hash,
      path: workingPath ?? file.path,
      thumbPath: info.kind === FILE_KINDS.IMAGE ? thumbPath : null,
      addedAt: Date.now(),
      ...details,
    };
    store.addFile(batch, record);
    res.status(201).json({ file: store.serializeFile(record), batch: { fileCount: batch.files.size, totalBytes: batch.totalBytes } });
  } catch (err) {
    await discard();
    next(err);
  }
});

router.delete('/:batchId/files/:fileId', loadBatch, async (req, res, next) => {
  try {
    store.assertBatchEditable(req.batch);
    await store.removeFile(req.batch, req.params.fileId);
    res.json(store.serializeBatch(req.batch));
  } catch (err) {
    next(err);
  }
});

router.get('/:batchId/files/:fileId/thumbnail', loadBatch, (req, res, next) => {
  const record = req.batch.files.get(req.params.fileId);
  if (!record?.thumbPath) {
    next(notFound('No preview is available for this file.'));
    return;
  }
  res.set('Cache-Control', 'private, max-age=3600');
  res.type('image/jpeg').sendFile(record.thumbPath, (err) => {
    if (err && !res.headersSent) next(notFound('No preview is available for this file.'));
  });
});

/** The file order of a request to process: every id once, every file still uploaded. */
function orderOf(req, batch) {
  if (store.isBatchBusy(batch)) {
    throw conflict('ALREADY_PROCESSING', 'This document is already being processed. Please wait for it to finish.', { jobId: batch.activeJobId });
  }
  if (batch.files.size === 0) {
    throw badRequest('EMPTY_UPLOAD', 'Please upload at least one PDF or image before processing.');
  }

  const order = req.body?.order ?? [...batch.files.keys()];
  if (!Array.isArray(order) || order.some((id) => typeof id !== 'string')) {
    throw badRequest('INVALID_ORDER', '"order" must be a list of file ids.');
  }
  if (new Set(order).size !== order.length) {
    throw badRequest('INVALID_ORDER', 'The file order contains the same file more than once.');
  }
  const missing = order.filter((id) => !batch.files.has(id));
  if (missing.length) {
    throw badRequest('INVALID_ORDER', 'Some files in the order are no longer uploaded. Please refresh the file list.', { missing });
  }
  if (order.length === 0) {
    throw badRequest('EMPTY_UPLOAD', 'Please select at least one file to process.');
  }
  // Files not listed (e.g. an upload cancelled at the last moment) are simply left out.
  return order;
}

/** Start processing. Body: { order: [fileId, ...], options: { pageSize } } */
router.post('/:batchId/jobs', loadBatch, async (req, res, next) => {
  try {
    const batch = req.batch;
    const order = orderOf(req, batch);
    if (order.filter((id) => batch.files.get(id).kind === FILE_KINDS.PDF).length > 1) {
      throw badRequest('SEVERAL_PDFS', 'Several PDFs are processed one after the other, each on its own: use POST /api/batches/:batchId/series.');
    }
    const options = parseOptions(req.body?.options ?? {});
    const job = store.createJob(batch, { fileIds: order, options });
    executeJob(job, batch); // runs in the background
    res.status(202).json(store.serializeJob(job));
  } catch (err) {
    next(err);
  }
});

/**
 * Several PDFs: each is processed on its own, several at a time, with the same options.
 * Body: { order: [fileId, ...], options }. Follow it with GET /api/series/:id.
 */
router.post('/:batchId/series', loadBatch, async (req, res, next) => {
  try {
    const batch = req.batch;
    const order = orderOf(req, batch);
    if (order.some((id) => batch.files.get(id).kind !== FILE_KINDS.PDF)) {
      throw badRequest('NOT_PDFS', 'Only PDFs are processed one by one. Images are combined into one PDF: use POST /api/batches/:batchId/jobs.');
    }
    const options = parseOptions(req.body?.options ?? {});
    const series = store.createSeries(batch, { fileIds: order, options });
    runSeries(series); // runs in the background
    res.status(202).json(store.serializeSeries(series));
  } catch (err) {
    next(err);
  }
});

export default router;
