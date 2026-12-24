import { histogram, percentile, dilateMask, normalizeByBackground, upsampleGrid, tileInkLevels, fillGrid } from '../ops.js';

/**
 * Quality guard: objectively compares a processed page with its original.
 *
 * Strokes are defined at their 50% crossing between ink and paper (the
 * perceived edge), so the measurements separate "clearer" from merely
 * "darker/bolder":
 *
 *   recall     share of original text pixels still text in the output
 *              (detects broken/lost strokes and erased diacritics)
 *   growth     output text area / original text area
 *              (>1 means bolder strokes, <1 thinner)
 *   speckle    share of output text pixels that were clean paper before
 *              (artefacts created by the processing)
 *   faintKept  share of isolated faint marks (dots, light diacritics,
 *              faint strokes) that remain visible
 *   score      readability = contrast × min(1, contrast-to-noise / 12),
 *              computed for both original and output on the same regions
 */
export const GUARD_LIMITS = Object.freeze({
  minRecall: 0.9,
  minGrowth: 0.75,
  maxGrowth: 1.4,
  maxSpeckle: 0.06,
  minFaintKept: 0.35,
  minScoreRatio: 0.98,
});

export function readability(img, inkMask, paperMask) {
  let inkSum = 0;
  let inkN = 0;
  let pSum = 0;
  let pSq = 0;
  let pN = 0;
  for (let i = 0; i < img.length; i += 1) {
    const v = img[i];
    if (inkMask[i]) {
      inkSum += v;
      inkN += 1;
    } else if (paperMask[i]) {
      pSum += v;
      pSq += v * v;
      pN += 1;
    }
  }
  if (!inkN || !pN) return { contrast: 0, cnr: 0, score: 0, ink: 0, paper: 0 };
  const ink = inkSum / inkN;
  const paper = pSum / pN;
  const std = Math.sqrt(Math.max(0, pSq / pN - paper * paper));
  const contrast = Math.max(0, (paper - ink) / 255);
  const cnr = (paper - ink) / Math.max(std, 1.5);
  return { contrast, cnr, score: contrast * Math.min(1, Math.max(0, cnr) / 12), ink, paper };
}

/**
 * Local midpoint map: halfway between local paper (255 after flat-fielding)
 * and the local ink level. Ink levels are taken per region from regions that
 * contain clearly dark marks only (so stains or shading residue cannot pose
 * as text); other regions use the page-wide ink level.
 */
function boxBlur3(src, width, height) {
  const tmp = new Uint16Array(src.length);
  for (let y = 0; y < height; y += 1) {
    const r = y * width;
    for (let x = 1; x < width - 1; x += 1) tmp[r + x] = src[r + x - 1] + src[r + x] + src[r + x + 1];
    tmp[r] = src[r] * 3;
    tmp[r + width - 1] = src[r + width - 1] * 3;
  }
  const out = new Uint8Array(src.length);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      out[i] = (tmp[i - width] + tmp[i] + tmp[i + width]) / 9 + 0.5;
    }
  }
  return out;
}

async function localMidpoints(norm, width, height, delta) {
  const { levels, gw, gh, globalInk } = await tileInkLevels(norm, width, height, { inkThreshold: 255 - delta });
  const fallback = Number.isFinite(globalInk) ? globalInk : 0;
  const mids = fillGrid(levels, gw, gh, 2, fallback).map((ink) => (ink + 255) / 2);
  return { map: await upsampleGrid(mids, gw, gh, width, height), globalInk: fallback };
}

/** Build reference masks from the original page (once per page). */
export async function prepareReference({ gray, width, height, background, delta }) {
  const norm = normalizeByBackground(gray, background);
  const n = norm.length;
  const inkThreshold = 255 - delta;
  const { map: midMap, globalInk } = await localMidpoints(norm, width, height, delta);
  const hasInk = globalInk > 0 || norm.some((v) => v < inkThreshold);

  const inkMid = new Uint8Array(n);
  const paperClear = new Uint8Array(n);
  let inkCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (norm[i] < midMap[i]) {
      inkMid[i] = 1;
      inkCount += 1;
    } else if (norm[i] >= 255 - delta / 2) paperClear[i] = 1;
  }
  // Faint marks that are not just the soft edge of a normal stroke.
  // Flat-fielding brightens shaded areas and amplifies their noise by
  // paper/background, so the noise margin is scaled the same way locally.
  const sample = [];
  for (let i = 0; i < n; i += 97) sample.push(background[i]);
  sample.sort((a, b) => a - b);
  const paperRef = sample[sample.length >> 1] || 255;
  const near = dilateMask(inkMid, width, height, 3);
  const faint = new Uint8Array(n);
  let faintCount = 0;
  // Edges are judged on a 3×3-smoothed copy over a 4-px span: real marks
  // (strokes, dots, pulli) keep their edges, while grain averages away.
  const smooth = boxBlur3(norm, width, height);
  for (let y = 2; y < height - 2; y += 1) {
    for (let x = 2; x < width - 2; x += 1) {
      const i = y * width + x;
      const localDelta = delta * Math.max(1, paperRef / Math.max(1, background[i]));
      if (near[i] || norm[i] < midMap[i] || norm[i] >= 255 - localDelta) continue;
      let darkNeighbours = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) if ((dx || dy) && norm[i + dy * width + dx] < 255 - localDelta) darkNeighbours += 1;
      }
      const sx = Math.abs(smooth[i - 2] - smooth[i + 2]);
      const sy = Math.abs(smooth[i - 2 * width] - smooth[i + 2 * width]);
      const slope = sx > sy ? sx : sy;
      if (darkNeighbours >= 3 && slope >= Math.max(0.3 * (255 - smooth[i]), 0.5 * localDelta)) {
        faint[i] = 1;
        faintCount += 1;
      }
    }
  }
  const before = readability(gray, inkMid, paperClear);
  return { width, height, gray, inkMid, paperClear, faint, inkCount, faintCount, before, hasInk: hasInk && inkCount > 0 };
}

export function evaluateOutput(ref, out) {
  if (!ref.hasInk) {
    return { pass: true, recall: 1, growth: 1, speckle: 0, faintKept: 1, before: ref.before.score, after: ref.before.score, quality: 1, reasons: [] };
  }
  const inkHist = histogram(out, ref.inkMid);
  const paperHist = histogram(out, ref.paperClear);
  const outInk = percentile(inkHist, 0.5);
  const outPaper = Number.isFinite(percentile(paperHist, 0.5)) ? percentile(paperHist, 0.5) : 255;
  const outMid = (outInk + outPaper) / 2;
  const visible = outPaper - Math.max(10, 0.1 * (outPaper - outInk));

  let hit = 0;
  let outCount = 0;
  let speck = 0;
  let faintKeptN = 0;
  for (let i = 0; i < out.length; i += 1) {
    const isInk = out[i] < outMid;
    if (isInk) {
      outCount += 1;
      if (ref.inkMid[i]) hit += 1;
      else if (ref.paperClear[i]) speck += 1;
    }
    if (ref.faint[i] && out[i] < visible) faintKeptN += 1;
  }
  const recall = hit / ref.inkCount;
  const growth = outCount / ref.inkCount;
  const speckle = outCount ? speck / outCount : 0;
  const faintRelevant = ref.faintCount > 0.005 * ref.inkCount;
  const faintKept = faintRelevant ? faintKeptN / ref.faintCount : 1;
  const after = readability(out, ref.inkMid, ref.paperClear);

  const L = GUARD_LIMITS;
  const reasons = [];
  if (recall < L.minRecall) reasons.push(`${Math.round((1 - recall) * 100)}% of text pixels would be lost`);
  if (growth > L.maxGrowth) reasons.push(`strokes would become ${Math.round((growth - 1) * 100)}% bolder`);
  if (growth < L.minGrowth) reasons.push(`strokes would become ${Math.round((1 - growth) * 100)}% thinner`);
  if (speckle > L.maxSpeckle) reasons.push(`${Math.round(speckle * 100)}% of output marks are new artefacts`);
  if (faintKept < L.minFaintKept) reasons.push(`only ${Math.round(faintKept * 100)}% of faint marks/diacritics survive`);
  if (after.score < ref.before.score * L.minScoreRatio) reasons.push('readability would not improve');

  const quality = after.score
    * recall * recall
    * Math.max(0, 1 - Math.abs(growth - 1) * 0.6)
    * (1 - speckle)
    * Math.sqrt(Math.max(faintKept, 0.01));
  return {
    pass: reasons.length === 0,
    recall,
    growth,
    speckle,
    faintKept,
    before: ref.before.score,
    after: after.score,
    contrastBefore: ref.before.contrast,
    contrastAfter: after.contrast,
    quality,
    reasons,
  };
}
