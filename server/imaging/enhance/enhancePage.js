import fs from 'node:fs/promises';
import path from 'node:path';
import { loadRgb, savePng, savePreview, saveOverlay } from '../raster.js';
import { renderPdfPage } from '../pdfRenderer.js';
import { analyzePage } from '../analysis/analyzePage.js';
import { classifyPage } from '../analysis/classifier.js';
import { composeBackground, upsampleGrid } from '../ops.js';
import { prepareReference, evaluateOutput } from './qualityGuard.js';
import { STRATEGIES } from './strategies.js';
import { cleanEdges } from '../edges/cleanEdges.js';
import { cleanNoise, noiseOff } from '../noise/cleanNoise.js';
import { removeStamps, stampsOff } from '../stamps/removeStamps.js';
import { measurePage } from '../../watermark/pages.js';
import { measurePictures } from '../analysis/pictures.js';

const PREVIEW_SIDE = 1600;
const THUMB_SIDE = 220;
const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

async function loadSource(task) {
  const { source, outDir, pageId, maxPixels } = task;
  if (source.type === 'image') {
    const r = await loadRgb(source.path, { maxPixels });
    return { ...r, originalFile: { path: source.path, format: source.format } };
  }
  // PDF page: render once, keep a lossless copy so overrides never re-render.
  const originalPath = path.join(outDir, `${pageId}-original.png`);
  const exists = await fs.stat(originalPath).then(() => true, () => false);
  if (exists && source.cachedRaster) {
    const r = await loadRgb(originalPath);
    return { ...r, ...source.cachedRaster, originalFile: { path: originalPath, format: 'png' } };
  }
  const r = await renderPdfPage(source.path, source.pageIndex, source.dpi, { maxPixels });
  // Lean (no review): the copy is written only if the page is kept as scanned (see enhancePage).
  if (task.lean) return { ...r, originalFile: { path: originalPath, format: 'png' }, unsavedOriginal: true };
  await savePng(r.rgb, r.width, r.height, 3, originalPath);
  return { ...r, originalFile: { path: originalPath, format: 'png' } };
}

function edgesOff(summary) {
  return { enabled: false, applied: false, skipped: null, summary, operations: [], kept: [], keptCount: 0, sides: null, checks: null, stats: null, ms: 0 };
}

/**
 * Process one page end to end:
 *   read → analyse → clean the edges (Phase 3: detect → clean → validate) →
 *   analyse the cleaned page → classify → choose strategy → render candidates →
 *   evaluate each against the page → keep the best that passes →
 *   remove noise from it (Phase 4: detect → clean → validate, or keep it as is) →
 *   remove stamps (Phase 5: detect → separate → restore → validate, or keep it as is) →
 *   write lossless output + previews.
 *
 * `task.strategy` is 'auto', a strategy id, or 'original'. In 'auto', a page with pictures
 * (see measurePictures) is kept as scanned, like 'original': the methods would grey and flatten them.
 * `task.edgeCleaning` (default true) switches Phase 3 edge cleaning for this page.
 * `task.noiseRemoval` (default true) switches Phase 4 noise removal for this page.
 * `task.stampRemoval` (default true) switches Phase 5 stamp removal for this page;
 * `task.stampDecisions` ([{ bbox, action: 'remove'|'keep' }]) holds the user's choices.
 * `task.lean` (several PDFs at once, no review): the same processing and the same output, without
 * the files only the review shows (previews, thumbnail, overlays, the page before each step).
 */
export async function enhancePage(task) {
  const t0 = Date.now();
  const { outDir, pageId } = task;
  const requested = task.strategy || 'auto';
  const edgeRequested = task.edgeCleaning !== false;
  const noiseRequested = task.noiseRemoval !== false;
  const stampRequested = task.stampRemoval !== false;
  const stampDecisions = task.stampDecisions ?? [];
  const lean = Boolean(task.lean);
  const src = await loadSource(task);
  const { width, height } = src;
  const tLoad = Date.now();

  const files = {
    previewOriginal: path.join(outDir, `${pageId}-before.jpg`),
    previewProcessed: path.join(outDir, `${pageId}-after.jpg`),
    thumb: path.join(outDir, `${pageId}-thumb.jpg`),
    processed: path.join(outDir, `${pageId}-processed.png`),
    regions: null,
    cleanedPreview: null,
    cleaned: null,
    enhancedPreview: null, // the page before noise removal, only when noise was removed
    enhanced: null,
    noiseRegions: null,
    stampedPreview: null, // the page before stamp removal, only when a stamp was removed
    stamped: null,
    stampRegions: null,
  };
  // Optional files of an earlier run of this page must not outlive it.
  await Promise.all(['regions.png', 'cleaned-preview.jpg', 'cleaned.png', 'enhanced-preview.jpg', 'enhanced.png', 'noise-regions.png',
    'stamped-preview.jpg', 'stamped.png', 'stamp-regions.png']
    .map((name) => fs.rm(path.join(outDir, `${pageId}-${name}`), { force: true })));
  if (lean) Object.assign(files, { previewOriginal: null, previewProcessed: null, thumb: null });
  else await savePreview(src.rgb, width, height, 3, files.previewOriginal, PREVIEW_SIDE);

  let analysis = await analyzePage(src);
  const pictures = requested === 'auto' ? await measurePictures(src) : null;
  const keep = requested === 'original' ? 'Original page selected: nothing on the page is changed.'
    : pictures?.reason === 'pictures' ? 'This page has pictures, so it is kept as scanned: the automatic methods would turn them gray and flatten them. Choose a method for this page to process it anyway.'
      : pictures?.reason === 'colour' ? 'This page has large coloured areas, so it is kept as scanned: the automatic methods would turn them gray and darken their edges. Choose a method for this page to process it anyway.'
      : null;
  let page = src; // the page Phase 2 enhances: the original, or its edge-cleaned version
  let edges;
  if (keep) edges = edgesOff(keep);
  else if (!edgeRequested) edges = edgesOff('Edge cleaning is switched off for this page.');
  else {
    const cleaned = await cleanEdges({ rgb: src.rgb, width, height, luma: analysis.internals.lumaFull, metrics: analysis.metrics });
    edges = cleaned.report;
    if (cleaned.overlay && !lean) {
      files.regions = path.join(outDir, `${pageId}-regions.png`);
      await saveOverlay(cleaned.overlay.rgba, cleaned.overlay.width, cleaned.overlay.height, files.regions);
    }
    if (cleaned.changed) {
      page = { ...src, rgb: cleaned.rgb };
      if (!lean) {
        files.cleanedPreview = path.join(outDir, `${pageId}-cleaned-preview.jpg`);
        files.cleaned = path.join(outDir, `${pageId}-cleaned.png`);
        await Promise.all([
          savePreview(cleaned.rgb, width, height, 3, files.cleanedPreview, PREVIEW_SIDE),
          savePng(cleaned.rgb, width, height, 3, files.cleaned, { compressionLevel: 2 }),
        ]);
      }
      // Phase 2 measures the cleaned page: borders and shadows no longer skew it.
      analysis = await analyzePage(page);
    }
  }
  const { rgb } = page;
  const { metrics, internals } = analysis;
  const classification = classifyPage(metrics);
  const tAnalyse = Date.now();

  const base = {
    pageId,
    width,
    height,
    density: src.density ?? null,
    limited: Boolean(src.limited),
    sourceWidth: src.sourceWidth ?? width,
    sourceHeight: src.sourceHeight ?? height,
    pageWidthPt: src.pageWidthPt ?? null,
    pageHeightPt: src.pageHeightPt ?? null,
    metrics,
    classification,
    requestedStrategy: requested,
    requestedEdgeCleaning: edgeRequested,
    requestedNoiseRemoval: noiseRequested,
    requestedStampRemoval: stampRequested,
    stampDecisions,
    edges,
    pictures,
  };

  if (keep) {
    await fs.rm(files.processed, { force: true });
    if (src.unsavedOriginal) await savePng(src.rgb, width, height, 3, src.originalFile.path);
    if (!lean) {
      await fs.copyFile(files.previewOriginal, files.previewProcessed);
      await savePreview(src.rgb, width, height, 3, files.thumb, THUMB_SIDE);
    }
    return {
      ...base,
      watermarkSpace: await measurePage(base, { data: src.rgb, width, height, channels: 3 }),
      noise: noiseOff(keep),
      stamps: stampsOff(keep),
      strategy: requested === 'original'
        ? { id: 'original', label: 'Original (no processing)', candidate: 'original', candidateLabel: 'Original page, unchanged', bw: false, fallback: false }
        : pictures.reason === 'pictures'
          ? { id: 'original', label: 'Original (page with pictures)', candidate: 'original', candidateLabel: 'Original page, unchanged: it has pictures', bw: false, fallback: false, reason: keep }
          : { id: 'original', label: 'Original (page with colour areas)', candidate: 'original', candidateLabel: 'Original page, unchanged: it has large coloured areas', bw: false, fallback: false, reason: keep },
      quality: null,
      attempts: [],
      output: { path: src.originalFile.path, format: src.originalFile.format },
      files,
      timings: { totalMs: Date.now() - t0 },
    };
  }

  const strategyId = requested !== 'auto' && STRATEGIES[requested] ? requested : classification.category;
  const strategy = STRATEGIES[strategyId];
  const background = await upsampleGrid(composeBackground(internals.grid, 0.15), internals.grid.gw, internals.grid.gh, width, height);
  const ref = await prepareReference({ gray: internals.lumaFull, width, height, background, delta: internals.delta });
  const ctx = {
    rgb,
    luma: internals.lumaFull,
    width,
    height,
    metrics,
    flags: classification.flags,
    grid: internals.grid,
    delta: internals.delta,
    ref,
    allowBW: !classification.flags.lowResolution && !classification.flags.illustrations,
    cache: new Map(),
  };

  // Render and score every candidate.
  const attempts = [];
  for (const candidate of strategy.candidates(ctx)) {
    const started = Date.now();
    let output;
    let evaluation;
    try {
      output = await candidate.run(ctx);
      if (!output || output.length !== width * height) throw new Error('candidate produced an image of the wrong size');
      evaluation = evaluateOutput(ref, output);
    } catch (err) {
      evaluation = { pass: false, quality: 0, reasons: [`failed: ${err.message}`] };
    }
    attempts.push({ candidate, output, evaluation, ms: Date.now() - started });
  }

  // Choose: best passing (preference order breaks near-ties); conservative as last resort.
  const passing = attempts.filter((a) => a.evaluation.pass && !a.candidate.conservative);
  let chosen;
  let fallback = false;
  if (passing.length) {
    const effective = (a) => a.evaluation.quality / (a.candidate.preferMargin || 1);
    const best = Math.max(...passing.map(effective));
    chosen = passing.find((a) => effective(a) >= best * 0.97);
  } else {
    chosen = attempts.find((a) => a.candidate.conservative && a.output) ?? attempts.find((a) => a.output);
    fallback = true;
  }

  const tProcess = Date.now();
  // Phase 4: noise removal works on the finished enhancement, so whatever goes
  // wrong here, the enhanced page is still there to use.
  let final = chosen.output;
  let e = chosen.evaluation;
  let noise;
  if (!noiseRequested) noise = noiseOff('Noise removal is switched off for this page.');
  else {
    try {
      const cleaned = await cleanNoise({ img: chosen.output, width, height, flags: classification.flags, pageRef: ref, pageEvaluation: chosen.evaluation });
      noise = cleaned.report;
      if (cleaned.overlay && !lean) {
        files.noiseRegions = path.join(outDir, `${pageId}-noise-regions.png`);
        await saveOverlay(cleaned.overlay.rgba, cleaned.overlay.width, cleaned.overlay.height, files.noiseRegions);
      }
      if (cleaned.changed) {
        if (!lean) {
          files.enhancedPreview = path.join(outDir, `${pageId}-enhanced-preview.jpg`);
          files.enhanced = path.join(outDir, `${pageId}-enhanced.png`);
          await Promise.all([
            savePreview(chosen.output, width, height, 1, files.enhancedPreview, PREVIEW_SIDE),
            savePng(chosen.output, width, height, 1, files.enhanced, { compressionLevel: 2 }),
          ]);
        }
        final = cleaned.img;
        e = cleaned.evaluation ?? e;
      }
    } catch (err) {
      final = chosen.output;
      Object.assign(files, { enhancedPreview: null, enhanced: null, noiseRegions: null });
      noise = { ...noiseOff(`Noise removal could not be completed (${err.message}); the enhanced page was kept.`), enabled: true, reverted: true };
    }
  }
  const tNoise = Date.now();
  // Phase 5: stamps come off last, so the page before stamp removal is always complete.
  let stamps;
  if (!stampRequested) stamps = stampsOff('Stamp removal is switched off for this page.');
  else {
    const before = final;
    try {
      const cleaned = await removeStamps({ img: before, rgb, width, height, pageRef: ref, pageEvaluation: e, decisions: stampDecisions });
      stamps = cleaned.report;
      if (cleaned.overlay && !lean) {
        files.stampRegions = path.join(outDir, `${pageId}-stamp-regions.png`);
        await saveOverlay(cleaned.overlay.rgba, cleaned.overlay.width, cleaned.overlay.height, files.stampRegions);
      }
      if (cleaned.changed) {
        if (!lean) {
          files.stampedPreview = path.join(outDir, `${pageId}-stamped-preview.jpg`);
          files.stamped = path.join(outDir, `${pageId}-stamped.png`);
          await Promise.all([
            savePreview(before, width, height, 1, files.stampedPreview, PREVIEW_SIDE),
            savePng(before, width, height, 1, files.stamped, { compressionLevel: 2 }),
          ]);
        }
        final = cleaned.img;
        e = cleaned.evaluation ?? e;
      }
    } catch (err) {
      final = before;
      Object.assign(files, { stampedPreview: null, stamped: null, stampRegions: null });
      stamps = { ...stampsOff(`Stamp removal could not be completed (${err.message}); the page before it was kept.`), enabled: true, reverted: true };
    }
  }
  const tStamps = Date.now();
  await Promise.all([
    savePng(final, width, height, 1, files.processed),
    lean ? null : savePreview(final, width, height, 1, files.previewProcessed, PREVIEW_SIDE),
    lean ? null : savePreview(final, width, height, 1, files.thumb, THUMB_SIDE),
  ]);

  const failedReasons = attempts.filter((a) => !a.evaluation.pass && !a.candidate.conservative)
    .map((a) => `${a.candidate.label}: ${a.evaluation.reasons.join('; ')}`);
  return {
    ...base,
    // Phase 6: where the bottom of the finished page is free for the watermark.
    watermarkSpace: await measurePage(base, { data: final, width, height, channels: 1 }),
    noise,
    stamps,
    strategy: {
      id: strategyId,
      label: fallback ? 'Conservative Enhancement' : strategy.label,
      categoryLabel: strategy.label,
      candidate: chosen.candidate.id,
      candidateLabel: chosen.candidate.label,
      bw: Boolean(chosen.candidate.bw),
      fallback,
      fallbackReason: fallback ? failedReasons.join(' | ') || 'No candidate improved readability safely.' : null,
      mixWeights: ctx.mixWeights ? ctx.mixWeights.map((w) => round(w, 2)) : null,
    },
    quality: {
      readabilityBefore: round(e.before),
      readabilityAfter: round(e.after),
      contrastBefore: round(e.contrastBefore),
      contrastAfter: round(e.contrastAfter),
      textPreserved: round(e.recall),
      strokeWeightChange: round(e.growth - 1),
      artefacts: round(e.speckle),
      faintDetailKept: round(e.faintKept),
    },
    attempts: attempts.map((a) => ({
      id: a.candidate.id,
      label: a.candidate.label,
      chosen: a === chosen,
      pass: a.evaluation.pass,
      quality: round(a.evaluation.quality),
      textPreserved: round(a.evaluation.recall),
      strokeWeightChange: round((a.evaluation.growth ?? 1) - 1),
      artefacts: round(a.evaluation.speckle),
      reasons: a.evaluation.reasons,
      ms: a.ms,
    })),
    output: { path: files.processed, format: 'gray-png' },
    files,
    timings: { loadMs: tLoad - t0, analyseMs: tAnalyse - tLoad, edgesMs: edges.ms, processMs: tProcess - tAnalyse, noiseMs: tNoise - tProcess, stampsMs: tStamps - tNoise, totalMs: Date.now() - t0 },
  };
}
