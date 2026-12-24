import { pdfPassthroughStage } from './stages/pdfPassthrough.js';
import { imagesToPdfStage } from './stages/imagesToPdf.js';
import { expandPagesStage } from './stages/expandPages.js';
import { enhancePagesStage } from './stages/enhancePages.js';
import { assemblePdfStage } from './stages/assemblePdf.js';
import { watermarkStage } from './stages/watermark.js';
import { compressStage } from './stages/compress.js';
import { FILE_KINDS } from '../utils/fileTypes.js';

/**
 * The processing pipeline: an ordered list of independent stages.
 *
 * Each stage is `{ id, label, isEnabled(ctx), run(ctx) }` and communicates only
 * through the shared context:
 *   ctx.inputs    ordered uploaded file records (read-only)
 *   ctx.pages     ordered page images still to be assembled (image workflow)
 *   ctx.document  { path, pages } once a PDF exists
 *   ctx.options   validated options (see ./options.js)
 *   ctx.workDir   private temp folder for this job
 *
 * Planned stages slot in without touching the others:
 *   page stages (operate on ctx.pages, before assembly):
 *     black & white conversion, border/dot cleanup, text enhancement,
 *     noise/artifact removal, stamp removal
 *   document stages (operate on ctx.document, after assembly): the watermark, then
 *     compression, which stays last because it measures the finished file
 */
export const STAGES = [
  pdfPassthroughStage,
  // --- future page-level stages go here ---
  imagesToPdfStage,
  watermarkStage,
  // --- future document-level stages go here ---
  compressStage,
];

/**
 * Named pipelines:
 *   direct   Phase 1 behaviour (no enhancement): PDF copy / images → PDF
 *   enhance  Phase 2 adaptive mode, step 1: pages → analysis → enhancement
 *            (stops for the user's before/after review)
 *   build    Phase 2 adaptive mode, step 2: enhanced pages → PDF
 * Document-level stages (Phase 6: the watermark; Phase 7: compression) are appended to
 * `direct` and `build`.
 */
export const PIPELINES = {
  direct: STAGES,
  enhance: [expandPagesStage, enhancePagesStage],
  build: [assemblePdfStage, watermarkStage, compressStage],
};

export class CancelledError extends Error {
  constructor() {
    super('Processing was cancelled.');
    this.name = 'CancelledError';
  }
}

/**
 * Run all enabled stages. `onProgress({ stage, completed, total, percent, message })`
 * is called as work advances. Resolves with the context (ctx.document, ctx.pages).
 */
export async function runPipeline({
  inputs, options, workDir, title, enhancedPages = null, onProgress = () => {}, isCancelled = () => false,
  stages = STAGES, requireDocument = true, lean = false,
}) {
  const inputKind = inputs[0]?.kind;
  const direct = options.enhancement !== 'adaptive';
  const ctx = {
    inputs,
    inputsById: new Map(inputs.map((f) => [f.id, f])),
    inputKind,
    pages: direct && inputKind === FILE_KINDS.IMAGE ? inputs.map((f) => ({ ...f })) : [],
    enhancedPages,
    document: null,
    options,
    workDir,
    title,
    lean, // no review will follow: workers skip the files only the review shows
    isCancelled,
    throwIfCancelled() {
      if (isCancelled()) throw new CancelledError();
    },
    reportProgress: () => {},
  };

  const active = stages.filter((s) => s.isEnabled(ctx));
  for (let index = 0; index < active.length; index += 1) {
    const stage = active[index];
    ctx.throwIfCancelled();
    ctx.reportProgress = (completed, total, message) => {
      const stageFraction = total > 0 ? Math.min(1, completed / total) : 0;
      const percent = Math.round(((index + stageFraction) / active.length) * 100);
      onProgress({ stage: stage.label, completed, total, percent: Math.min(percent, 99), message: message ?? stage.label });
    };
    // Re-check: an earlier stage may have made this one unnecessary.
    if (!stage.isEnabled(ctx)) continue;
    ctx.reportProgress(0, 1);
    await stage.run(ctx);
  }

  if (requireDocument && !ctx.document) throw new Error('The pipeline finished without producing a document.');
  return ctx;
}
