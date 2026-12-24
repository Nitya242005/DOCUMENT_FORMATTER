import {
  luma, resizeGray, resizeRgb, estimateBackgroundGrid, composeBackground, upsampleGrid,
  normalizeByBackground, histogram, percentile, gridStats, clamp, tileInkLevels,
} from '../ops.js';

/** Analysis runs on a copy whose long side is at most this (the page itself is untouched). */
const ANALYSIS_LONG_SIDE = 2000;

const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

/**
 * Measure the visual condition of one page. Pure measurement: no decisions
 * are made here (see classifier.js).
 *
 * Returns { metrics, internals } where internals are reused by the
 * enhancement step (full-resolution luma and the background grid).
 */
export async function analyzePage({ rgb, width, height, density }) {
  const lumaFull = luma(rgb, width, height);
  const aScale = Math.min(1, ANALYSIS_LONG_SIDE / Math.max(width, height));
  const aw = Math.max(1, Math.round(width * aScale));
  const ah = Math.max(1, Math.round(height * aScale));
  const aGray = aScale < 1 ? await resizeGray(lumaFull, width, height, aw, ah, 'lanczos3') : lumaFull;
  const aRgb = aScale < 1 ? await resizeRgb(rgb, width, height, aw, ah) : rgb;
  const n = aw * ah;

  // --- Background (paper) estimate and illumination evenness ------------
  const grid = await estimateBackgroundGrid(aGray, aw, ah);
  const bgGrid = composeBackground(grid, 0.15);
  const bg = await upsampleGrid(bgGrid, grid.gw, grid.gh, aw, ah);
  const norm = normalizeByBackground(aGray, bg);
  const bgStats = gridStats(bgGrid);
  const unevenness = (bgStats.p95 - bgStats.p5) / Math.max(1, bgStats.p95);

  // --- Noise: spread of paper pixels around the local background --------
  const normHist = histogram(norm);
  const paperCut = percentile(normHist, 0.5);
  const resid = new Uint32Array(256);
  for (let i = 0; i < n; i += 1) {
    if (norm[i] >= paperCut) resid[clamp(aGray[i] - bg[i] + 128, 0, 255)] += 1;
  }
  const residMed = percentile(resid, 0.5);
  const absDev = new Uint32Array(256);
  for (let v = 0; v < 256; v += 1) absDev[Math.min(255, Math.abs(v - residMed))] += resid[v];
  const paperLevelForNoise = Math.max(1, bgStats.p50);
  const noise = (1.4826 * percentile(absDev, 0.5) * 255) / paperLevelForNoise;

  // Ink = clearly darker than the local paper, with a margin that adapts to noise.
  const delta = clamp(4 * noise, 14, 80);
  const inkThreshold = 255 - delta;

  // --- Ink statistics ------------------------------------------------------
  const inkMask = new Uint8Array(n);
  let inkCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (norm[i] < inkThreshold) {
      inkMask[i] = 1;
      inkCount += 1;
    }
  }
  const coverage = inkCount / n;
  const inkHist = histogram(norm, inkMask);
  const inkCore = inkCount ? percentile(inkHist, 0.25) : 255;
  const inkMedian = inkCount ? percentile(inkHist, 0.5) : 255;
  const inkContrast = (255 - inkCore) / 255;

  // Faintest text region (regions are only counted if their marks look like
  // strokes), so partly faded pages are not judged by their best part only.
  const tiles = await tileInkLevels(norm, aw, ah, { inkThreshold });
  const tileLevels = Array.from(tiles.levels).filter(Number.isFinite).sort((a, b) => a - b);
  const faintestInk = tileLevels.length >= 3 ? tileLevels[Math.floor(0.9 * (tileLevels.length - 1))] : inkCore;

  const paperMask = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) paperMask[i] = norm[i] >= 255 - delta / 2 ? 1 : 0;
  const rawPaperHist = histogram(aGray, paperMask);
  const rawInkHist = histogram(aGray, inkMask);
  const paperRaw = percentile(rawPaperHist, 0.5);
  const inkRaw = inkCount ? percentile(rawInkHist, 0.25) : paperRaw;

  // --- Stroke geometry (50% crossing between ink core and paper) ----------
  const mid = (inkCore + 255) / 2;
  const range = Math.max(1, 255 - inkCore);
  let strokePixels = 0;
  let boundary = 0;
  let gradSum = 0;
  let flatMid = 0;
  const midLo = inkCore + 0.3 * range;
  for (let y = 1; y < ah - 1; y += 1) {
    for (let x = 1; x < aw - 1; x += 1) {
      const i = y * aw + x;
      const v = norm[i];
      const gx = Math.abs(norm[i + 1] - norm[i - 1]) / 2;
      const gy = Math.abs(norm[i + aw] - norm[i - aw]) / 2;
      const g = gx > gy ? gx : gy;
      if (v < mid) {
        strokePixels += 1;
        if (norm[i - 1] >= mid || norm[i + 1] >= mid || norm[i - aw] >= mid || norm[i + aw] >= mid) {
          boundary += 1;
          gradSum += g;
        }
      }
      // Smooth mid-tones away from edges indicate pictures/illustrations, not text.
      if (v > midLo && v < inkThreshold && g < 0.06 * range) flatMid += 1;
    }
  }
  const strokeWidth = boundary ? (2 * strokePixels) / boundary / aScale : 0;
  // Edge transition width in full-resolution pixels (contrast / slope).
  const edgeWidth = boundary && gradSum ? range / (gradSum / boundary) / aScale : 0;
  const flatMidtoneFraction = flatMid / n;

  // --- Colour of the paper --------------------------------------------------
  let yellowSum = 0;
  let satSum = 0;
  let inkSatSum = 0;
  let paperCount = 0;
  let inkSatCount = 0;
  for (let i = 0, j = 0; i < n; i += 1, j += 3) {
    const r = aRgb[j];
    const g = aRgb[j + 1];
    const b = aRgb[j + 2];
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    if (paperMask[i]) {
      yellowSum += (r + g) / 2 - b;
      satSum += mx ? (mx - mn) / mx : 0;
      paperCount += 1;
    } else if (inkMask[i]) {
      inkSatSum += mx ? (mx - mn) / mx : 0;
      inkSatCount += 1;
    }
  }

  const metrics = {
    width,
    height,
    megapixels: round((width * height) / 1e6, 1),
    density: density ?? null,
    shortSide: Math.min(width, height),
    paperLevel: round(paperRaw, 0),
    inkLevel: round(inkRaw, 0),
    rawContrast: round((paperRaw - inkRaw) / 255),
    inkContrast: round(inkContrast),
    faintestInkContrast: round((255 - faintestInk) / 255),
    inkMedianNormalized: round(inkMedian, 0),
    inkCoverage: round(coverage, 4),
    unevenness: round(unevenness, 3),
    backgroundMin: round(bgStats.p5, 0),
    backgroundMax: round(bgStats.p95, 0),
    noise: round(noise, 1),
    inkThreshold: round(inkThreshold, 0),
    strokeWidth: round(strokeWidth, 1),
    edgeWidth: round(edgeWidth, 1),
    flatMidtoneFraction: round(flatMidtoneFraction, 4),
    paperYellowness: round(paperCount ? yellowSum / paperCount : 0, 1),
    paperSaturation: round(paperCount ? satSum / paperCount : 0, 3),
    inkSaturation: round(inkSatCount ? inkSatSum / inkSatCount : 0, 3),
  };
  return { metrics, internals: { lumaFull, grid, delta } };
}
