import fs from 'node:fs/promises';
import path from 'node:path';
import { enhanceOnWorker, getEnhancerPool } from '../../services/enhancer.js';

/** Record for a page whose processing failed: the original is kept unchanged. */
export function failedPageRecord(task, err) {
  return {
    ...task,
    error: `This page could not be processed (${err.message}). The original page is kept unchanged.`,
    classification: null,
    metrics: null,
    strategy: { id: 'original', label: 'Original (processing failed)', candidate: 'original', candidateLabel: 'Original page, unchanged', bw: false, fallback: true },
    quality: null,
    attempts: [],
    edges: null,
    noise: null,
    stamps: null,
    files: null,
    output: { path: task.source.path, format: task.source.type === 'pdf' ? 'pdf-page' : task.source.format },
  };
}

/**
 * Adaptive mode, step 2: analyse, classify and enhance every page
 * independently, in parallel on worker threads. One failing page never stops
 * the document: it falls back to its original.
 */
export const enhancePagesStage = {
  id: 'enhance-pages',
  label: 'Analysing and enhancing pages',
  isEnabled: (ctx) => ctx.options.enhancement === 'adaptive' && !ctx.pages.length,
  async run(ctx) {
    const outDir = path.join(ctx.workDir, 'pages');
    await fs.mkdir(outDir, { recursive: true });
    const tasks = ctx.pageTasks;
    const total = tasks.length;
    const edgeCleaning = ctx.options?.edgeCleaning !== false;
    const noiseRemoval = ctx.options?.noiseRemoval !== false;
    const stampRemoval = ctx.options?.stampRemoval !== false;
    const results = new Array(total);
    let next = 0;
    let done = 0;
    ctx.reportProgress(0, total, `Analysing page 1 of ${total}`);

    const lane = async () => {
      while (next < total) {
        ctx.throwIfCancelled();
        const task = tasks[next];
        next += 1;
        let record;
        try {
          record = { ...task, ...(await enhanceOnWorker({ ...task, outDir, strategy: 'auto', edgeCleaning, noiseRemoval, stampRemoval, lean: Boolean(ctx.lean) })), error: null };
        } catch (err) {
          if (ctx.isCancelled()) throw err;
          record = { ...failedPageRecord(task, err), requestedEdgeCleaning: edgeCleaning, requestedNoiseRemoval: noiseRemoval, requestedStampRemoval: stampRemoval };
        }
        results[task.index] = { ...record, version: 1 };
        done += 1;
        const label = record.strategy?.label ? ` · ${record.strategy.label}` : '';
        ctx.reportProgress(done, total, `Enhanced page ${done} of ${total}${label}`);
      }
    };
    const lanes = Math.min(total, getEnhancerPool().size);
    await Promise.all(Array.from({ length: lanes }, lane));
    ctx.pages = results;
  },
};
