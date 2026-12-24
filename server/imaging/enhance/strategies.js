import {
  estimateBackgroundGrid, composeBackground, upsampleGrid, normalizeByBackground, levelsLut, applyLut,
  localInkStretch, softThresholdLut, mildSharpen, mixChannels, histogram, percentile, clamp,
} from '../ops.js';
import { CATEGORIES } from '../analysis/classifier.js';

/**
 * Enhancement strategies. Each strategy turns the page analysis into an
 * ordered list of *candidates* (most suitable first, most conservative last).
 * The engine renders every candidate, the quality guard scores it against the
 * original, and the best candidate that passes is kept. A conservative
 * candidate always exists, so a page is never processed destructively.
 *
 * Candidates are composed from a small set of building blocks:
 *   grey conversion    Rec.601 luma, or a contrast-optimal channel mix that
 *                      neutralises yellow/brown paper
 *   flat-field         divide by the estimated paper background
 *   ink stretch        locally restore faded ink (smooth, capped gain)
 *   levels             linear black/white points (clearer, not bolder)
 *   soft adaptive B&W  Sauvola + global threshold with an anti-aliased ramp
 *   mild sharpen       only for measurably blurred scans
 */

// ---------------------------------------------------------------------------
// Building blocks with per-page caching
// ---------------------------------------------------------------------------

function cached(ctx, key, fn) {
  if (!ctx.cache.has(key)) ctx.cache.set(key, fn());
  return ctx.cache.get(key);
}

/** Weights favouring the channels where ink and paper differ most. */
function contrastWeights(ctx) {
  const { rgb, ref } = ctx;
  const n = ref.inkMid.length;
  const paper = [0, 0, 0];
  const ink = [0, 0, 0];
  let pn = 0;
  let inn = 0;
  for (let i = 0; i < n; i += 5) {
    const j = i * 3;
    if (ref.inkMid[i]) {
      ink[0] += rgb[j]; ink[1] += rgb[j + 1]; ink[2] += rgb[j + 2]; inn += 1;
    } else if (ref.paperClear[i]) {
      paper[0] += rgb[j]; paper[1] += rgb[j + 1]; paper[2] += rgb[j + 2]; pn += 1;
    }
  }
  if (!pn || !inn) return [0.299, 0.587, 0.114];
  const c = paper.map((p, k) => Math.max(0, p / pn - ink[k] / inn) ** 2);
  const total = c[0] + c[1] + c[2];
  if (total === 0) return [0.299, 0.587, 0.114];
  return c.map((v) => v / total);
}

const grayFor = (ctx, mode) => cached(ctx, `gray:${mode}`, async () => {
  if (mode === 'luma') return ctx.luma;
  ctx.mixWeights = contrastWeights(ctx);
  return mixChannels(ctx.rgb, ctx.width, ctx.height, ctx.mixWeights);
});

const backgroundFor = (ctx, mode, maxDrop) => cached(ctx, `bg:${mode}:${maxDrop}`, async () => {
  const gray = await grayFor(ctx, mode);
  const grid = mode === 'luma' ? ctx.grid : await cached(ctx, `grid:${mode}`, () => estimateBackgroundGrid(gray, ctx.width, ctx.height));
  return upsampleGrid(composeBackground(grid, maxDrop), grid.gw, grid.gh, ctx.width, ctx.height);
});

const normalizedFor = (ctx, mode, maxDrop) => cached(ctx, `norm:${mode}:${maxDrop}`, async () => {
  const gray = await grayFor(ctx, mode);
  return normalizeByBackground(gray, await backgroundFor(ctx, mode, maxDrop));
});

function inkLevels(img, inkThreshold) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < img.length; i += 1) if (img[i] < inkThreshold) hist[img[i]] += 1;
  return { p10: percentile(hist, 0.1), p25: percentile(hist, 0.25) };
}

function whiteCut(ctx, gain = 1) {
  return clamp(2.5 * ctx.metrics.noise * gain + 4, 6, Math.max(6, ctx.delta * 0.8));
}

/** Linear levels after flat-fielding: ink core → black, paper (and its grain) → white. */
function cleanLevels(ctx, img, gain = 1) {
  const inkThreshold = 255 - ctx.delta * Math.max(1, gain);
  const { p10 } = inkLevels(img, Math.max(inkThreshold, 128));
  const black = Number.isFinite(p10) ? Math.min(p10, 200) : 0;
  const white = 255 - whiteCut(ctx, gain);
  return applyLut(img, levelsLut(black, Math.max(white, black + 30)));
}

async function stretchFaded(ctx, img) {
  const noise = Math.max(1, ctx.metrics.noise);
  const { data, medianGain } = await localInkStretch(img, ctx.width, ctx.height, {
    inkThreshold: 255 - ctx.delta,
    targetInk: 30,
    // Cleaner scans tolerate more amplification of faint ink.
    maxGain: clamp(20 / noise, 2.5, 6),
    paperCut: Math.min(2.5 * noise + 1, ctx.delta / 2),
  });
  return { img: data, gain: medianGain };
}

/** img must already be flat-fielded and ink-equalised (see normalizedGray). */
function adaptiveBW(ctx, img, gain = 1) {
  const { p25 } = inkLevels(img, 255 - ctx.delta * Math.max(1, gain));
  const ink = Number.isFinite(p25) ? p25 : 0;
  // The ramp spans ~45% of the ink→paper range: ink cores become solid black
  // and paper pure white, but each edge keeps its original anti-aliasing
  // (no staircase edges at 100–200% zoom).
  const softness = Math.max(clamp(0.22 * (255 - ink), 12, 60), ctx.metrics.noise * gain * 1.5);
  return applyLut(img, softThresholdLut((ink + 255) / 2, softness));
}

const maybeSharpen = async (ctx, img) => (ctx.flags.blurry && !ctx.flags.lowResolution
  ? mildSharpen(img, ctx.width, ctx.height)
  : img);

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

/** Always-safe fallback: the original greyscale with a near-identity stretch. */
const conservative = {
  id: 'conservative',
  label: 'Conservative (original tones, gentle stretch)',
  conservative: true,
  async run(ctx) {
    const hist = histogram(ctx.luma);
    const black = Math.min(percentile(hist, 0.005), ctx.metrics.inkLevel);
    const white = Math.max(percentile(hist, 0.995), ctx.metrics.paperLevel);
    return applyLut(ctx.luma, levelsLut(black, white));
  },
};

function normalizedGray({ id, label, gray = 'luma', maxDrop = 0.15, stretch = false, bw = false, sharpen = false, preferMargin = 1 }) {
  return {
    id,
    label,
    bw,
    preferMargin,
    async run(ctx) {
      let img = await normalizedFor(ctx, gray, maxDrop);
      let gain = 1;
      // B&W always equalises ink per region, which makes its threshold locally adaptive.
      if (stretch || bw) ({ img, gain } = await stretchFaded(ctx, img));
      if (bw) return adaptiveBW(ctx, img, gain);
      img = cleanLevels(ctx, img, gain);
      return sharpen ? maybeSharpen(ctx, img) : img;
    },
  };
}

const minimal = {
  id: 'preserve',
  label: 'Preserve (at most a gentle tone adjustment)',
  async run(ctx) {
    const m = ctx.metrics;
    if (ctx.flags.blank || (m.paperLevel >= 245 && m.inkLevel <= 35)) return ctx.luma;
    const black = clamp(m.inkLevel - 10, 0, 40);
    const white = clamp(m.paperLevel - 5, 215, 255);
    return applyLut(ctx.luma, levelsLut(black, white));
  },
};

// ---------------------------------------------------------------------------
// Strategies (one per page condition)
// ---------------------------------------------------------------------------

export const STRATEGIES = {
  minimal: {
    ...CATEGORIES.minimal,
    candidates: () => [minimal, conservative],
  },
  grayscale: {
    ...CATEGORIES.grayscale,
    candidates: (ctx) => [
      normalizedGray({ id: 'grayscale-clean', label: 'Background normalisation + levels', stretch: ctx.flags.faded, sharpen: true }),
      ...(ctx.allowBW ? [normalizedGray({ id: 'grayscale-bw', label: 'Adaptive black & white', stretch: ctx.flags.faded, bw: true, preferMargin: 1.08 })] : []),
      conservative,
    ],
  },
  faded: {
    ...CATEGORIES.faded,
    candidates: (ctx) => [
      ...(ctx.allowBW ? [normalizedGray({ id: 'faded-bw', label: 'Local contrast restoration + adaptive black & white', gray: ctx.flags.colourCast ? 'mix' : 'luma', stretch: true, bw: true })] : []),
      normalizedGray({ id: 'faded-gray', label: 'Local contrast restoration (grayscale)', gray: ctx.flags.colourCast ? 'mix' : 'luma', stretch: true }),
      normalizedGray({ id: 'faded-mild', label: 'Background normalisation + levels', gray: ctx.flags.colourCast ? 'mix' : 'luma' }),
      conservative,
    ],
  },
  aged: {
    ...CATEGORIES.aged,
    candidates: (ctx) => [
      ...(ctx.allowBW ? [normalizedGray({ id: 'aged-bw', label: 'Colour-neutral grey + paper whitening + adaptive black & white', gray: 'mix', stretch: ctx.flags.faded, bw: true })] : []),
      normalizedGray({ id: 'aged-gray', label: 'Colour-neutral grey + paper whitening', gray: 'mix', stretch: ctx.flags.faded, sharpen: true }),
      normalizedGray({ id: 'aged-luma', label: 'Paper whitening (luma)' }),
      conservative,
    ],
  },
  illumination: {
    ...CATEGORIES.illumination,
    candidates: (ctx) => {
      const gray = ctx.flags.colourCast ? 'mix' : 'luma';
      return [
        ...(ctx.allowBW ? [normalizedGray({ id: 'illumination-bw', label: 'Illumination correction + adaptive black & white', gray, maxDrop: 0.35, stretch: ctx.flags.faded, bw: true })] : []),
        normalizedGray({ id: 'illumination-gray', label: 'Illumination correction (grayscale)', gray, maxDrop: 0.35, stretch: ctx.flags.faded, sharpen: true }),
        normalizedGray({ id: 'illumination-mild', label: 'Gentle illumination correction', gray, maxDrop: 0.15 }),
        conservative,
      ];
    },
  },
  exposure: {
    ...CATEGORIES.exposure,
    candidates: (ctx) => [
      normalizedGray({ id: 'exposure-gray', label: 'Exposure normalisation + levels', stretch: ctx.flags.faded || ctx.flags.overexposed, sharpen: true }),
      ...(ctx.allowBW ? [normalizedGray({ id: 'exposure-bw', label: 'Exposure normalisation + adaptive black & white', stretch: ctx.flags.faded || ctx.flags.overexposed, bw: true, preferMargin: 1.08 })] : []),
      {
        id: 'exposure-levels',
        label: 'Global levels only',
        async run(c) {
          const hist = histogram(c.luma);
          return applyLut(c.luma, levelsLut(percentile(hist, 0.01), percentile(hist, 0.99)));
        },
      },
      conservative,
    ],
  },
};

/** Options offered for manual per-page override in the review screen. */
export const STRATEGY_CHOICES = [
  { id: 'auto', label: 'Automatic (recommended)' },
  ...Object.entries(STRATEGIES).map(([id, s]) => ({ id, label: s.label })),
  { id: 'original', label: 'Original (no processing)' },
];
