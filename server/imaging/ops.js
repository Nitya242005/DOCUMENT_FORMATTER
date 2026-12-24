import { createHash } from 'node:crypto';
/**
 * Low-level pixel operations on 8-bit single-channel images.
 *
 * An image is `{ data: Uint8Array, width, height }` (one byte per pixel,
 * 0 = black, 255 = white). Everything here is deterministic, lossless with
 * respect to resolution (no resampling of the page itself), and written as
 * tight typed-array loops so full-resolution pages stay fast.
 */
import sharp from 'sharp';

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

// ---------------------------------------------------------------------------
// Histograms and statistics
// ---------------------------------------------------------------------------

export function histogram(data, mask) {
  const hist = new Uint32Array(256);
  if (mask) {
    for (let i = 0; i < data.length; i += 1) if (mask[i]) hist[data[i]] += 1;
  } else {
    for (let i = 0; i < data.length; i += 1) hist[data[i]] += 1;
  }
  return hist;
}

export function histCount(hist) {
  let n = 0;
  for (let i = 0; i < 256; i += 1) n += hist[i];
  return n;
}

/** p in [0, 1]. Returns NaN for an empty histogram. */
export function percentile(hist, p) {
  const total = histCount(hist);
  if (total === 0) return NaN;
  const target = p * (total - 1);
  let acc = 0;
  for (let i = 0; i < 256; i += 1) {
    acc += hist[i];
    if (acc > target) return i;
  }
  return 255;
}

export function histMean(hist) {
  let n = 0;
  let s = 0;
  for (let i = 0; i < 256; i += 1) {
    n += hist[i];
    s += hist[i] * i;
  }
  return n ? s / n : NaN;
}

export function histStd(hist) {
  const m = histMean(hist);
  let n = 0;
  let s = 0;
  for (let i = 0; i < 256; i += 1) {
    n += hist[i];
    s += hist[i] * (i - m) * (i - m);
  }
  return n ? Math.sqrt(s / n) : NaN;
}

/** Otsu's threshold of a histogram. */
export function otsu(hist) {
  const total = histCount(hist);
  let sumAll = 0;
  for (let i = 0; i < 256; i += 1) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let threshold = 127;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

export function median(values) {
  const arr = Float64Array.from(values.filter((v) => Number.isFinite(v))).sort();
  if (arr.length === 0) return NaN;
  const mid = arr.length >> 1;
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

// ---------------------------------------------------------------------------
// Colour → grey
// ---------------------------------------------------------------------------

/** Rec.601 luma from interleaved RGB. */
export function luma(rgb, width, height) {
  const out = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < out.length; i += 1, j += 3) {
    out[i] = (rgb[j] * 299 + rgb[j + 1] * 587 + rgb[j + 2] * 114 + 500) / 1000;
  }
  return out;
}

/** Weighted channel mix; weights must sum to 1. */
export function mixChannels(rgb, width, height, [wr, wg, wb]) {
  const out = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < out.length; i += 1, j += 3) {
    out[i] = clamp(Math.round(rgb[j] * wr + rgb[j + 1] * wg + rgb[j + 2] * wb), 0, 255);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resampling helpers (only for analysis maps, never for the output page)
// ---------------------------------------------------------------------------

export async function resizeGray(data, width, height, newWidth, newHeight, kernel = 'linear') {
  const out = await sharp(data, { raw: { width, height, channels: 1 }, limitInputPixels: false })
    .resize(newWidth, newHeight, { fit: 'fill', kernel })
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

export async function resizeRgb(data, width, height, newWidth, newHeight) {
  const out = await sharp(data, { raw: { width, height, channels: 3 }, limitInputPixels: false })
    .resize(newWidth, newHeight, { fit: 'fill', kernel: 'linear' })
    .raw()
    .toBuffer();
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

/**
 * Smoothly upsample a small grid of values (0-255) to full page size. The same grid is often
 * enlarged to the same size several times for one page: the last few results are kept (found by
 * content, so the answer is exactly the same) and every caller gets a copy of its own.
 */
const upsampled = [];
export async function upsampleGrid(grid, gw, gh, width, height) {
  const bytes = Uint8Array.from(grid, (v) => clamp(Math.round(v), 0, 255));
  const key = `${gw}x${gh}>${width}x${height}:${createHash('sha1').update(bytes).digest('base64')}`;
  const hit = upsampled.find((e) => e.key === key);
  if (hit) return Uint8Array.from(hit.data);
  const out = await sharp(bytes, { raw: { width: gw, height: gh, channels: 1 } })
    .resize(width, height, { fit: 'fill', kernel: 'cubic' })
    .toColourspace('b-w')
    .raw()
    .toBuffer();
  const data = new Uint8Array(out.buffer, out.byteOffset, out.length);
  upsampled.unshift({ key, data: Uint8Array.from(data) });
  upsampled.length = Math.min(upsampled.length, 3);
  return data;
}

/**
 * Median filter on a coarse grid. Outside the grid, values are extended by
 * odd reflection (2·edge − mirror), which keeps linear gradients unbiased up
 * to the border; plain truncation would pull edge values towards the
 * interior (e.g. under-correct a shadow along the binding edge).
 */
function medianFilterGrid(grid, gw, gh, radius) {
  const out = new Float64Array(grid.length);
  const buf = [];
  const at = (x, y) => grid[y * gw + x];
  const alongX = (x, y) => {
    if (x >= 0 && x < gw) return at(x, y);
    const edge = x < 0 ? 0 : gw - 1;
    const mirror = x < 0 ? Math.min(gw - 1, -x) : Math.max(0, 2 * (gw - 1) - x);
    return 2 * at(edge, y) - at(mirror, y);
  };
  const ext = (x, y) => {
    if (y >= 0 && y < gh) return alongX(x, y);
    const edge = y < 0 ? 0 : gh - 1;
    const mirror = y < 0 ? Math.min(gh - 1, -y) : Math.max(0, 2 * (gh - 1) - y);
    return 2 * alongX(x, edge) - alongX(x, mirror);
  };
  for (let y = 0; y < gh; y += 1) {
    for (let x = 0; x < gw; x += 1) {
      buf.length = 0;
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          const v = ext(x + dx, y + dy);
          if (Number.isFinite(v)) buf.push(v);
        }
      }
      buf.sort((a, b) => a - b);
      out[y * gw + x] = buf.length ? buf[buf.length >> 1] : NaN;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Background (paper) estimation
// ---------------------------------------------------------------------------

/** Solve A x = b (small dense system) by Gaussian elimination with pivoting. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k += 1) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12));
}

const polyTerms = (x, y) => [1, x, y, x * x, x * y, y * y, x * x * x, x * x * y, x * y * y, y * y * y];

/**
 * Fit a smooth cubic surface to the grid with robust (Tukey-style) weights.
 * Real illumination changes (gutter shadows, vignetting, fading towards an
 * edge) are smooth and are followed by the surface; abrupt dark regions
 * (illustrations, heavy headings) are outliers and do not pull the fit.
 */
function robustSurface(grid, gw, gh) {
  const pts = [];
  for (let y = 0; y < gh; y += 1) {
    for (let x = 0; x < gw; x += 1) {
      const v = grid[y * gw + x];
      if (Number.isFinite(v)) pts.push({ t: polyTerms((x + 0.5) / gw - 0.5, (y + 0.5) / gh - 0.5), v, w: 1 });
    }
  }
  const n = 10;
  let coef = new Array(n).fill(0);
  coef[0] = median(pts.map((p) => p.v));
  if (pts.length < 20) return grid.map(() => coef[0]);
  for (let iter = 0; iter < 6; iter += 1) {
    const A = Array.from({ length: n }, () => new Array(n).fill(0));
    const b = new Array(n).fill(0);
    for (const p of pts) {
      for (let i = 0; i < n; i += 1) {
        b[i] += p.w * p.t[i] * p.v;
        for (let j = 0; j < n; j += 1) A[i][j] += p.w * p.t[i] * p.t[j];
      }
    }
    for (let i = 0; i < n; i += 1) A[i][i] += 1e-6;
    coef = solve(A, b);
    const residuals = pts.map((p) => p.v - p.t.reduce((s, t, i) => s + t * coef[i], 0));
    const sigma = 1.4826 * median(residuals.map(Math.abs)) + 1;
    pts.forEach((p, i) => {
      const r = residuals[i];
      const a = Math.abs(r) / (2.5 * sigma);
      p.w = a >= 1 ? 0.02 : (1 - a * a) ** 2;
    });
  }
  const out = new Float64Array(gw * gh);
  for (let y = 0; y < gh; y += 1) {
    for (let x = 0; x < gw; x += 1) {
      const t = polyTerms((x + 0.5) / gw - 0.5, (y + 0.5) / gh - 0.5);
      out[y * gw + x] = t.reduce((s, tt, i) => s + tt * coef[i], 0);
    }
  }
  return out;
}

/**
 * Estimate the paper brightness across the page on a coarse grid.
 *
 * 1. Work on a reduced copy (analysis only; the page itself is never resized).
 * 2. Per tile, take the 90th percentile: paper dominates almost every tile,
 *    so this ignores text strokes.
 * 3. Median-filter the grid to suppress tiles fully covered by dark marks.
 * 4. Fit a robust smooth surface (see robustSurface).
 *
 * Returns the raw tile grid and the surface; composeBackground() combines them.
 */
export async function estimateBackgroundGrid(gray, width, height) {
  const scale = Math.min(1, 1024 / Math.max(width, height));
  const sw = Math.max(1, Math.round(width * scale));
  const sh = Math.max(1, Math.round(height * scale));
  const small = scale < 1 ? await resizeGray(gray, width, height, sw, sh) : gray;
  const tile = Math.max(8, Math.round(Math.max(sw, sh) / 36));
  const gw = Math.max(1, Math.ceil(sw / tile));
  const gh = Math.max(1, Math.ceil(sh / tile));
  const raw = new Float64Array(gw * gh);
  const hist = new Uint32Array(256);
  for (let ty = 0; ty < gh; ty += 1) {
    for (let tx = 0; tx < gw; tx += 1) {
      hist.fill(0);
      const x0 = tx * tile;
      const y0 = ty * tile;
      const x1 = Math.min(sw, x0 + tile);
      const y1 = Math.min(sh, y0 + tile);
      for (let y = y0; y < y1; y += 1) {
        const row = y * sw;
        for (let x = x0; x < x1; x += 1) hist[small[row + x]] += 1;
      }
      raw[ty * gw + tx] = percentile(hist, 0.9);
    }
  }
  const med = medianFilterGrid(raw, gw, gh, gw * gh > 400 ? 2 : 1);
  const surface = robustSurface(med, gw, gh);
  return { gw, gh, med, surface };
}

/**
 * Final background grid: local estimate, but never more than `maxDrop`
 * below the smooth surface. This lets genuine shadows/gradients be removed
 * while large genuine dark marks (illustrations, heavy headings) are NOT
 * treated as paper and washed out.
 */
export function composeBackground(grid, maxDrop = 0.15) {
  const out = new Float64Array(grid.med.length);
  for (let i = 0; i < out.length; i += 1) {
    const floor = grid.surface[i] * (1 - maxDrop);
    out[i] = clamp(Math.max(grid.med[i], floor), 8, 255);
  }
  return out;
}

export function gridStats(values) {
  const sorted = Float64Array.from(values).sort();
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
  return { p5: at(0.05), p50: at(0.5), p95: at(0.95), min: sorted[0], max: sorted[sorted.length - 1] };
}

// ---------------------------------------------------------------------------
// Tone operations
// ---------------------------------------------------------------------------

/** Flat-field correction: divide by the background so paper becomes white. */
export function normalizeByBackground(gray, background) {
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i += 1) {
    const bg = background[i] || 1;
    const v = (gray[i] * 255) / bg;
    out[i] = v >= 255 ? 255 : v + 0.5;
  }
  return out;
}

export function applyLut(data, lut) {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) out[i] = lut[data[i]];
  return out;
}

/**
 * Linear levels (optionally with gamma). A linear stretch keeps the 50%
 * crossing of every stroke edge in place, so text gets *clearer* without
 * getting *bolder*.
 */
export function levelsLut(black, white, gamma = 1) {
  const lut = new Uint8Array(256);
  const lo = clamp(black, 0, 254);
  const hi = clamp(white, lo + 1, 255);
  for (let i = 0; i < 256; i += 1) {
    const t = clamp((i - lo) / (hi - lo), 0, 1);
    lut[i] = Math.round(255 * (gamma === 1 ? t : t ** gamma));
  }
  return lut;
}

/**
 * Per-region ink level on a coarse grid (25th percentile of dark pixels).
 *
 * A region only gets a level if its dark pixels look like *strokes*: at least
 * 30% of them sit on a sharp edge (local slope ≥ 25% of their darkness and
 * above the noise-derived ink margin).
 * Smooth residue from stains, shading or paper texture fails this test, so it
 * can never be mistaken for faint ink and amplified. Regions without strokes
 * are NaN.
 */
export async function tileInkLevels(img, width, height, { inkThreshold, tilesAcross = 14 }) {
  const scale = Math.min(1, 1024 / Math.max(width, height));
  const sw = Math.max(1, Math.round(width * scale));
  const sh = Math.max(1, Math.round(height * scale));
  // Nearest sampling keeps true pixel values: averaging would make thin strokes
  // look lighter than they are and bias the ink level.
  const small = scale < 1 ? await resizeGray(img, width, height, sw, sh, 'nearest') : img;
  const tile = Math.max(16, Math.round(Math.max(sw, sh) / tilesAcross));
  const gw = Math.ceil(sw / tile);
  const gh = Math.ceil(sh / tile);
  const levels = new Float64Array(gw * gh).fill(NaN);
  const hist = new Uint32Array(256);
  const all = new Uint32Array(256);
  const margin = 255 - inkThreshold;
  for (let ty = 0; ty < gh; ty += 1) {
    for (let tx = 0; tx < gw; tx += 1) {
      hist.fill(0);
      let n = 0;
      let edgy = 0;
      for (let y = Math.max(1, ty * tile); y < Math.min(sh - 1, (ty + 1) * tile); y += 1) {
        for (let x = Math.max(1, tx * tile); x < Math.min(sw - 1, (tx + 1) * tile); x += 1) {
          const i = y * sw + x;
          const v = small[i];
          if (v >= inkThreshold) continue;
          hist[v] += 1;
          n += 1;
          const gx = Math.abs(small[i + 1] - small[i - 1]);
          const gy = Math.abs(small[i + sw] - small[i - sw]);
          // Central difference spans 2 px: a slope of 25% of the darkness per px,
          // and steeper than the noise-derived ink margin (so grain is not "edges").
          if ((gx > gy ? gx : gy) >= Math.max(0.5 * (255 - v), margin)) edgy += 1;
        }
      }
      if (n >= 25 && edgy >= 0.3 * n) {
        levels[ty * gw + tx] = percentile(hist, 0.25);
        for (let v = 0; v < 256; v += 1) all[v] += hist[v];
      }
    }
  }
  const globalInk = histCount(all) ? percentile(all, 0.25) : NaN;
  return { levels: medianFilterGrid(levels, gw, gh, 1), gw, gh, globalInk };
}

/** Fill NaN cells from valid neighbours, `rings` cells deep; the rest get `fallback`. */
export function fillGrid(grid, gw, gh, rings, fallback) {
  let cur = Float64Array.from(grid);
  for (let r = 0; r < rings; r += 1) {
    const next = Float64Array.from(cur);
    for (let y = 0; y < gh; y += 1) {
      for (let x = 0; x < gw; x += 1) {
        if (Number.isFinite(cur[y * gw + x])) continue;
        let s = 0;
        let c = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
            const v = cur[yy * gw + xx];
            if (Number.isFinite(v)) {
              s += v;
              c += 1;
            }
          }
        }
        if (c) next[y * gw + x] = s / c;
      }
    }
    cur = next;
  }
  return cur.map((v) => (Number.isFinite(v) ? v : fallback));
}

/**
 * Local contrast restoration for faded text: estimate how dark the ink is in
 * each region and scale darkness so faint regions reach the same ink level as
 * well-preserved ones. Paper (255) is a fixed point, and the gain varies
 * smoothly, so strokes keep their shape. Gain is capped to avoid amplifying
 * regions that contain only noise.
 */
export async function localInkStretch(norm, width, height, { inkThreshold, targetInk = 30, maxGain = 3.5, paperCut = 0 }) {
  const { levels, gw, gh, globalInk } = await tileInkLevels(norm, width, height, { inkThreshold });
  // Text regions get their own gain; neighbouring cells inherit it so text at a
  // region border is not cut off; regions without strokes are left as they are.
  const filled = fillGrid(levels, gw, gh, 1, NaN);
  const ceiling = Math.min(inkThreshold, 254);
  const gainBytes = new Float64Array(filled.length);
  const gains = [];
  for (let i = 0; i < filled.length; i += 1) {
    const ink = filled[i];
    const gain = Number.isFinite(ink) ? clamp((255 - targetInk) / Math.max(1, 255 - Math.min(ink, ceiling)), 1, maxGain) : 1;
    if (Number.isFinite(levels[i])) gains.push(gain);
    gainBytes[i] = (gain - 1) * (255 / (maxGain - 1));
  }
  const gainMap = await upsampleGrid(gainBytes, gw, gh, width, height);
  const medianGain = gains.length ? median(gains) : 1;
  void globalInk;
  // Paper grain (darkness below `paperCut`) is suppressed BEFORE amplification
  // with a continuous soft clip: d < c → 0, c..2c → ramps back to 2c, above
  // 2c → unchanged. Real strokes and their 50% edges lie above 2c, so their
  // shape is untouched, while grain is not magnified into visible specks.
  const c = paperCut;
  const darkLut = new Float64Array(256);
  for (let d = 0; d < 256; d += 1) darkLut[d] = c <= 0 || d >= 2 * c ? d : d < c ? 0 : (d - c) * 2;
  const out = new Uint8Array(norm.length);
  const k = (maxGain - 1) / 255;
  for (let i = 0; i < norm.length; i += 1) {
    const gain = 1 + gainMap[i] * k;
    const v = 255 - darkLut[255 - norm[i]] * gain;
    out[i] = v <= 0 ? 0 : v + 0.5;
  }
  return { data: out, medianGain };
}

// ---------------------------------------------------------------------------
// Print-style black & white with soft edges
// ---------------------------------------------------------------------------

/**
 * Black & white conversion at the 50% crossing between ink and paper, with a
 * narrow smooth ramp instead of a hard step. Callers first flat-field the
 * page and equalise the ink level per region (localInkStretch), so this
 * threshold is *locally adaptive*: it sits midway between the local paper
 * and the local ink everywhere on the page. Thresholding exactly at the
 * midpoint keeps the original stroke weight; the ramp keeps edges smooth at
 * 100–200% zoom so thin strokes are not broken by single-pixel decisions.
 */
export function softThresholdLut(threshold, softness) {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v += 1) {
    const f = (v - threshold) / (2 * softness) + 0.5;
    lut[v] = f <= 0 ? 0 : f >= 1 ? 255 : Math.round(255 * f * f * (3 - 2 * f));
  }
  return lut;
}

/** Gentle unsharp mask (only used for measurably blurry scans). */
export async function mildSharpen(data, width, height) {
  const out = await sharp(data, { raw: { width, height, channels: 1 }, limitInputPixels: false })
    .sharpen({ sigma: 0.8, m1: 0, m2: 1.2, x1: 2, y2: 6, y3: 12 })
    .toColourspace('b-w') // sharpen works in LAB and would otherwise return 3 channels
    .raw()
    .toBuffer();
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

// ---------------------------------------------------------------------------
// Binary masks
// ---------------------------------------------------------------------------

/** Dilate a 0/1 mask by `radius` pixels (square structuring element, separable, row-major). */
export function dilateMask(mask, width, height, radius) {
  // Square neighbourhood: every pixel within `radius` steps across and within `radius` steps down
  // of a set pixel (distances are whole pixels, so only the whole part of the radius counts).
  // Rows: every run of set pixels widens by the radius. Columns: a running count of the widened
  // rows inside the window says whether one of them is set.
  const out = new Uint8Array(mask.length);
  if (!(width > 0 && height > 0)) return out;
  const rad = radius >= 0 ? Math.min(Math.floor(radius), Math.max(width, height)) : 0;
  const tmp = new Uint8Array(mask.length);
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      if (!mask[row + x]) {
        x += 1;
        continue;
      }
      const s = x;
      while (x < width && mask[row + x]) x += 1;
      tmp.fill(1, row + Math.max(0, s - rad), row + Math.min(width, x + rad));
      if (y < minY) minY = y;
      maxY = y;
    }
  }
  if (maxY < 0) return out;
  const count = new Int32Array(width);
  const first = Math.max(0, minY - rad);
  const last = Math.min(height - 1, maxY + rad);
  // Window of rows [y - rad, y + rad]: start with the rows before the first output row.
  for (let r = Math.max(0, first - rad); r < Math.min(height, first + rad); r += 1) {
    const row = r * width;
    for (let x = 0; x < width; x += 1) count[x] += tmp[row + x];
  }
  for (let y = first; y <= last; y += 1) {
    const add = y + rad;
    if (add < height) {
      const row = add * width;
      for (let x = 0; x < width; x += 1) count[x] += tmp[row + x];
    }
    const drop = y - rad - 1;
    if (drop >= 0) {
      const row = drop * width;
      for (let x = 0; x < width; x += 1) count[x] -= tmp[row + x];
    }
    const row = y * width;
    for (let x = 0; x < width; x += 1) if (count[x]) out[row + x] = 1;
  }
  return out;
}
