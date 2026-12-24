import { parentPort } from 'node:worker_threads';
import sharp from 'sharp';
import { enhancePage } from './enhance/enhancePage.js';
import { findWatermarks, pdfFreeSpace } from '../watermark/pdfTasks.js';
import { comparePdfs, encodePage, losslessImage, pdfPagePicture, smallerImage } from '../compression/tasks.js';
import { checkPdf } from '../website/pdfCheck.js';

const KINDS = {
  'pdf-free-space': pdfFreeSpace,
  'find-watermarks': findWatermarks,
  'lossless-image': losslessImage,
  'encode-page': encodePage,
  'smaller-image': smallerImage,
  'compare-pdfs': comparePdfs,
  'pdf-page-picture': pdfPagePicture,
  'check-pdf': checkPdf,
};

// Each worker processes one page at a time; keep libvips' own threading and
// cache modest so several workers do not oversubscribe CPU and memory.
sharp.cache(false);
sharp.concurrency(2);

parentPort.on('message', async ({ id, task }) => {
  try {
    const result = await (KINDS[task.kind] ?? enhancePage)(task);
    parentPort.postMessage({ id, result });
  } catch (err) {
    parentPort.postMessage({ id, error: { message: err.message, stack: err.stack } });
  }
});
