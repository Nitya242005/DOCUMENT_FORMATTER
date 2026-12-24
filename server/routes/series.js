import { createReadStream } from 'node:fs';
import { Router } from 'express';
import * as store from '../services/batchStore.js';
import { conflict, gone } from '../utils/errors.js';
import { contentDisposition } from '../utils/format.js';

/** Several PDFs processed one by one (see services/seriesRunner.js): progress, cancel and the ZIP. */
const router = Router();

router.get('/:seriesId', (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(store.serializeSeries(store.getSeries(req.params.seriesId)));
  } catch (err) {
    next(err);
  }
});

/** Stop: the documents being processed now are stopped, the waiting ones are not started; the finished ones stay available. */
router.post('/:seriesId/cancel', (req, res, next) => {
  try {
    const series = store.getSeries(req.params.seriesId);
    if (store.isSeriesRunning(series)) {
      series.cancelled = true;
      for (const job of series.runningJobs ?? []) job.cancelled = true;
      series.wake?.();
    }
    res.status(202).json(store.serializeSeries(series));
  } catch (err) {
    next(err);
  }
});

/** The ZIP of all results. */
router.get('/:seriesId/zip', (req, res, next) => {
  try {
    const series = store.getSeries(req.params.seriesId);
    if (!series.zip || series.zip.status !== 'ready') {
      throw conflict('NOT_READY', store.isSeriesRunning(series) ? 'The documents are still being processed.' : 'There is no ZIP for this run.');
    }
    if (series.zip.deleted) throw gone('This ZIP has been removed from the server. Please process the files again.');
    res.set({
      'Content-Type': 'application/zip',
      'Content-Length': String(series.zip.size),
      'Content-Disposition': contentDisposition(series.zip.fileName),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    const stream = createReadStream(series.zip.file);
    stream.on('error', (err) => next(err));
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

export default router;
