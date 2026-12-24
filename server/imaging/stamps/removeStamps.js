/**
 * Phase 5: remove stamps from the finished page: detect → decide → separate the
 * stamp's ink from the page's ink → restore the paper → validate, or keep the
 * page exactly as it came in.
 *
 * Only pixels that were judged to be stamp ink (and their soft rim) change.
 * Page ink is never lightened, and nothing is drawn: what a stamp hides stays hidden.
 */
import { labelComponents, closeGray, boxBlur } from '../edges/morphology.js';
import { evaluateOutput } from '../enhance/qualityGuard.js';
import { sameSpot } from './decisions.js';
import { leastSquares } from './leastSquares.js';
import { detectStamps, hueGap, inkHue, outlineBox, outlineLevel } from './detectStamps.js';

const LABELS = { ring: 'Circular stamp', oval: 'Oval stamp', box: 'Rectangular stamp' };
const COLOURS = { removed: [220, 38, 38], review: [217, 119, 6], kept: [22, 163, 74] };

/** What a removal must satisfy; a stamp that fails is put back. */
export const STAMP_LIMITS = Object.freeze({
  minInkRemoved: 0.5, // share of the ink inside the outline that could be told apart from page ink
  maxPaperShift: 4, // grey levels between restored and surrounding paper
  minTextPreserved: 0.995,
});

const plural = (n, one) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
const sentence = (s) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}.` : '');
const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.round(p * (sorted.length - 1))];
};

function makeReport(summary, extra = {}) {
  return {
    enabled: true,
    applied: false,
    reverted: false,
    summary,
    detections: [],
    removedCount: 0,
    reviewCount: 0,
    keptCount: 0,
    checks: null,
    ms: 0,
    ...extra,
  };
}

export const stampsOff = (summary) => makeReport(summary, { enabled: false });

// ---------------------------------------------------------------------------
// Which ink belongs to the stamp

/** Cut the surroundings of a stamp out of the page and measure paper and ink there. */
function cutOut(img, width, height, shape) {
  const margin = Math.round(0.8 * Math.max(shape.a, shape.b)) + 20;
  const inner = outlineBox(shape, 1, width, height);
  const x0 = Math.max(0, inner[0] - margin);
  const y0 = Math.max(0, inner[1] - margin);
  const w = Math.min(width - 1, inner[2] + margin) - x0 + 1;
  const h = Math.min(height - 1, inner[3] + margin) - y0 + 1;
  const n = w * h;
  const grey = new Uint8Array(n);
  for (let y = 0; y < h; y += 1) grey.set(img.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + w), y * w);
  const r = Math.max(8, Math.round(Math.max(width, height) / 110));
  const bg = boxBlur(closeGray(grey, w, h, r), w, h, 3);
  const level = new Float32Array(n);
  const local = { ...shape, cx: shape.cx - x0, cy: shape.cy - y0 };
  const depths = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      level[i] = outlineLevel(local, x, y);
      const d = bg[i] - grey[i];
      if (d > 25 && level[i] < 1.02) depths.push(d);
    }
  }
  const inkDepth = Math.max(40, percentile(depths, 0.8));
  const cut = Math.max(16, 0.3 * inkDepth);
  const ink = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (bg[i] - grey[i] > cut) ink[i] = 1;
  return { x0, y0, w, h, n, grey, bg, level, ink, cut, inkDepth, r, size: Math.min(shape.a, shape.b) };
}

/**
 * Stamp ink of another colour: every pixel is split into neutral ink (the page's)
 * and stamp-coloured ink. Where neutral ink is present the pixel stays.
 */
function separateByColour(c, rgb, width, hue) {
  const { w, h, n, level, x0, y0, r, size } = c;
  const planes = [0, 1, 2].map((k) => {
    const p = new Uint8Array(n);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) p[y * w + x] = rgb[((y0 + y) * width + x0 + x) * 3 + k];
    return p;
  });
  const papers = planes.map((p) => boxBlur(closeGray(p, w, h, r), w, h, 3));
  const absorb = (k, i) => Math.max(0, papers[k][i] - planes[k][i]);
  // The stamp's own colour, measured on its clear pixels.
  const sums = [0, 0, 0];
  for (let i = 0; i < n; i += 1) {
    if (level[i] > 1.02) continue;
    const a = [absorb(0, i), absorb(1, i), absorb(2, i)];
    const k = inkHue(...a);
    if (k.max < 30 || k.chroma < 0.25 * k.max || hueGap(k.hue, hue) > 25) continue;
    for (let q = 0; q < 3; q += 1) sums[q] += a[q];
  }
  const top = Math.max(...sums);
  if (!top) return null;
  const s = sums.map((v) => v / top);
  const s1 = s[0] + s[1] + s[2];
  const s2 = s[0] ** 2 + s[1] ** 2 + s[2] ** 2;
  const det = 3 * s2 - s1 * s1;
  if (det < 0.02) return null;
  const neutral = new Uint8Array(n);
  const purity = new Float32Array(n); // share of neutral ink
  const dark = new Uint8Array(n);
  const own = [];
  const stampInk = new Uint8Array(n);
  const page = new Uint8Array(n);
  const candidate = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = [absorb(0, i), absorb(1, i), absorb(2, i)];
    const max = Math.max(...a);
    if (max < 8) continue;
    const sum = a[0] + a[1] + a[2];
    const dot = a[0] * s[0] + a[1] * s[1] + a[2] * s[2];
    let t = (s2 * sum - s1 * dot) / det;
    let u = (3 * dot - s1 * sum) / det;
    if (t < 0) {
      t = 0;
      u = dot / s2;
    } else if (u < 0) {
      u = 0;
      t = sum / 3;
    }
    neutral[i] = Math.min(255, t);
    purity[i] = t / (t + u + 1);
    dark[i] = max;
    if (level[i] < 1.02 && u > 20 && t < 0.2 * u) own.push(max);
    if (t > 22 && t > 0.32 * (t + u)) candidate[i] = 1;
    else if (u > 6) stampInk[i] = 1;
  }
  // Thick stamp ink looks greyish in places: weak neutral crumbs within it are stamp too.
  const strongest = [];
  for (let i = 0; i < n; i += 1) if (candidate[i] && level[i] > 1.05) strongest.push(neutral[i]);
  const textDepth = Math.max(70, percentile(strongest, 0.75));
  const parts = labelComponents(candidate, w, h);
  const ownDepth = percentile(own, 0.9);
  const peak = new Uint8Array(parts.count + 1);
  const deep = new Uint32Array(parts.count + 1);
  const low = new Float32Array(parts.count + 1).fill(9);
  const high = new Float32Array(parts.count + 1);
  const mix = new Float64Array(parts.count + 1);
  const rim = new Uint32Array(parts.count + 1);
  const soaked = new Uint32Array(parts.count + 1);
  const outside = new Uint8Array(parts.count + 1);
  for (let i = 0; i < n; i += 1) {
    const l = parts.labels[i];
    if (!l) continue;
    if (neutral[i] > peak[l]) peak[l] = neutral[i];
    mix[l] += purity[i];
    if (level[i] < low[l]) low[l] = level[i];
    if (level[i] > high[l]) high[l] = level[i];
    if (dark[i] > 1.3 * ownDepth) deep[l] += 1;
    if (level[i] > 1.03) outside[l] = 1;
    for (const j of [i - 1, i + 1, i - w, i + w]) {
      if (j < 0 || j >= n || parts.labels[j]) continue;
      rim[l] += 1;
      if (stampInk[j]) soaked[l] += 1;
    }
  }
  // A dark stretch of the outline itself: long, and always at the same distance.
  const onOutline = (l) => (high[l] - low[l]) * size < Math.max(5, 0.35 * Math.max(parts.x1[l] - parts.x0[l], parts.y1[l] - parts.y0[l])) && low[l] > 0.5
    && Math.max(parts.x1[l] - parts.x0[l], parts.y1[l] - parts.y0[l]) > 0.12 * size;
  const isPage = (l) => outside[l] === 1 || (!onOutline(l) && deep[l] > Math.max(6, 0.5 * parts.area[l])) // clearly darker than the stamp
    || (!onOutline(l) && peak[l] >= 0.6 * textDepth && mix[l] > 0.62 * parts.area[l] && (soaked[l] < 0.5 * rim[l] || peak[l] > 0.9 * textDepth));
  for (let i = 0; i < n; i += 1) {
    const l = parts.labels[i];
    if (!l) continue;
    if (isPage(l)) page[i] = 1;
    else stampInk[i] = 1;
  }
  return { page, stampInk, parts, isPage };
}

/**
 * A stamp pressed by hand is never a perfect circle or box. Follow the drawn line all
 * the way round and shift the measure, so that 1 is the line's outer side everywhere.
 */
function followOutline(c, shape) {
  const { w, h, n, level, ink, size } = c;
  const sectors = 120;
  const reach = Math.max(4, Math.round(0.08 * size));
  const width = 2 * reach + 1;
  const all = new Uint32Array(sectors * width);
  const on = new Uint32Array(sectors * width);
  const cx = shape.cx - c.x0;
  const cy = shape.cy - c.y0;
  const sectorOf = (x, y) => ((Math.atan2(y - cy, x - cx) / Math.PI + 1) / 2) * sectors;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const d = Math.round((level[i] - 1) * size) + reach;
      if (d < 0 || d >= width) continue;
      const k = (Math.floor(sectorOf(x, y)) % sectors) * width + d;
      all[k] += 1;
      if (ink[i]) on[k] += 1;
    }
  }
  const edge = new Array(sectors).fill(null);
  for (let q = 0; q < sectors; q += 1) {
    for (let d = width - 1; d >= 0 && edge[q] === null; d -= 1) {
      const k = q * width + d;
      if (all[k] && on[k] >= 0.6 * all[k]) edge[q] = d === width - 1 ? undefined : d - reach; // ink all the way out: other print
    }
  }
  // A smooth deviation (shifted, larger, flattened) is fitted to the places that agree;
  // where print crosses the line the edge lies far off, and those places drop out.
  const shape2 = (q) => {
    const t = ((q + 0.5) / sectors) * 2 * Math.PI;
    return [1, Math.cos(t), Math.sin(t), Math.cos(2 * t), Math.sin(2 * t)];
  };
  const known = [];
  edge.forEach((v, q) => {
    if (Number.isFinite(v)) known.push({ v, b: shape2(q) });
  });
  if (known.length < 0.4 * sectors) return;
  let fit = [percentile(known.map((k) => k.v), 0.5), 0, 0, 0, 0];
  const at = (b) => b.reduce((sum, v, k) => sum + v * fit[k], 0);
  for (const tolerance of [0.05 * size + 3, 0.035 * size + 2, 4, 3, 2.5, 2.5]) {
    const used = known.filter((k) => Math.abs(k.v - at(k.b)) <= tolerance);
    if (used.length < 0.3 * sectors) break;
    fit = leastSquares(used);
  }
  const smooth = Array.from({ length: sectors }, (_, q) => at(shape2(q)));
  for (let i = 0; i < n; i += 1) {
    if (level[i] < 0.5 || level[i] > 1.6) continue;
    const x = i % w;
    const p = sectorOf(x, (i - x) / w) - 0.5 + sectors;
    const q = Math.floor(p);
    const shift = smooth[q % sectors] + (smooth[(q + 1) % sectors] - smooth[q % sectors]) * (p - q);
    level[i] -= shift / size;
  }
}

/** Rings of the outline where most of the way round is ink: the drawn lines of the stamp. */
function lineZones(c, shape) {
  const { w, n, level, ink, size } = c;
  const bins = Math.ceil(size * 1.08) + 2;
  const all = new Uint32Array(bins);
  const on = new Uint32Array(bins);
  for (let i = 0; i < n; i += 1) {
    const k = Math.round(level[i] * size);
    if (k >= bins) continue;
    all[k] += 1;
    if (ink[i]) on[k] += 1;
  }
  const isLine = new Uint8Array(bins);
  const from = Math.floor(size * (shape.inner ? shape.inner - 0.08 : 0.86));
  const pad = Math.max(2, Math.round(w / 500));
  for (let k = Math.max(1, from); k < bins; k += 1) {
    if (!all[k] || on[k] < 0.4 * all[k]) continue;
    for (let d = -pad; d <= pad; d += 1) if (k + d >= 0 && k + d < bins) isLine[k + d] = 1;
  }
  return (i) => {
    const k = Math.round(level[i] * size);
    return k < bins && isLine[k] === 1;
  };
}

/**
 * Pieces of ink inside the outline that continue the page's own lines of text:
 * a line that passes under the stamp and comes out on the other side, or the
 * rest of a word that runs into it.
 */
function pageLinePieces(c, parts, state) {
  const { level, w } = c;
  const boxes = [];
  for (let l = 1; l <= parts.count; l += 1) {
    const bw = parts.x1[l] - parts.x0[l] + 1;
    const bh = parts.y1[l] - parts.y0[l] + 1;
    boxes[l] = { l, bw, bh, x0: parts.x0[l], x1: parts.x1[l], y0: parts.y0[l], y1: parts.y1[l], cy: (parts.y0[l] + parts.y1[l]) / 2 };
  }
  const outer = boxes.filter((b) => b && state[b.l] === 1 && b.bh >= 6 && b.bh < 0.9 * c.size && b.bw < 2.5 * c.size);
  if (!outer.length) return { taken: 0, hChar: 0 };
  // The usual letter height, by ink: crumbs are many but weigh little.
  outer.sort((p, q) => p.bh - q.bh);
  const weight = outer.reduce((sum, b) => sum + parts.area[b.l], 0);
  let passed = 0;
  const hChar = outer.find((b) => (passed += parts.area[b.l]) >= 0.5 * weight).bh;
  const letters = outer.filter((b) => b.bh > 0.5 * hChar && b.bh < 2 * hChar);
  const inside = boxes.filter((b) => b && state[b.l] === 2);
  let taken = 0;
  const take = (b) => {
    if (state[b.l] !== 2) return;
    state[b.l] = 1;
    taken += 1;
  };
  // Lines that come out on both sides. The span between the two nearest outside letters is page text.
  const edgeOf = (y) => {
    let first = -1;
    let last = -1;
    const row = Math.round(y) * w;
    for (let x = 0; x < w; x += 1) {
      if (level[row + x] <= 1) {
        if (first < 0) first = x;
        last = x;
      }
    }
    return [first, last];
  };
  for (const a of letters) {
    const [first, last] = edgeOf(a.cy);
    if (first < 0 || a.x1 > first + hChar || first - a.x1 > 2.5 * hChar) continue;
    for (const b of letters) {
      if (b.x0 < last - hChar || b.x0 - last > 2.5 * hChar || Math.abs(b.cy - a.cy) > 0.05 * (b.x0 - a.x1) + 0.35 * hChar) continue;
      for (const p of inside) {
        const t = ((p.x0 + p.x1) / 2 - a.x1) / Math.max(1, b.x0 - a.x1);
        const cy = a.cy + (b.cy - a.cy) * t;
        if (Math.abs(p.cy - cy) < 0.75 * hChar && p.bh < 2 * hChar) take(p);
      }
    }
  }
  // The rest of a line that runs into the stamp: normal spacing, same size, same line.
  for (let again = true; again;) {
    again = false;
    for (const p of inside) {
      if (state[p.l] !== 2 || p.bh < 0.5 * hChar || p.bh > 1.9 * hChar) continue;
      const near = boxes.some((b) => b && state[b.l] === 1 && b.bh > 0.5 * hChar && b.bh < 4 * hChar
        && Math.max(p.x0 - b.x1, b.x0 - p.x1) < 0.65 * hChar
        && Math.min(p.y1, b.y1) - Math.max(p.y0, b.y0) > 0.7 * Math.min(p.bh, b.bh));
      if (near) {
        take(p);
        again = true;
      }
    }
  }
  // Dots and signs that sit on a kept piece.
  for (const p of inside) {
    if (state[p.l] !== 2 || p.bh > 0.45 * hChar || p.bw > 0.6 * hChar) continue;
    if (boxes.some((b) => b && state[b.l] === 1 && b.bh > 0.5 * hChar && p.x1 >= b.x0 - 0.15 * hChar && p.x0 <= b.x1 + 0.35 * hChar && p.y1 >= b.y0 - 0.45 * hChar && p.y0 <= b.y1 + 0.2 * hChar)) take(p);
  }
  return { taken, hChar };
}

/** One ink for everything: tell stamp and page apart by where the strokes run. */
function separateByShape(c, shape) {
  const { w, h, n, level, ink, size } = c;
  if (shape.kind !== 'box') followOutline(c, shape);
  const onLine = lineZones(c, shape);
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (ink[i] && !onLine(i)) free[i] = 1;
  const parts = labelComponents(free, w, h);
  const limit = 1 + 3 / size;
  const state = new Uint8Array(parts.count + 1); // 1 page, 2 inside the stamp
  for (let l = 1; l <= parts.count; l += 1) state[l] = 2;
  // Ink that goes on outside is the page's. An outline is never fitted perfectly, so
  // pieces that only just reach out, or run along it, are still the stamp's.
  const low = new Float32Array(parts.count + 1).fill(9);
  const high = new Float32Array(parts.count + 1);
  for (let i = 0; i < n; i += 1) {
    const l = parts.labels[i];
    if (!l) continue;
    if (level[i] < low[l]) low[l] = level[i];
    if (level[i] > high[l]) high[l] = level[i];
  }
  const slack = 1 + Math.max(4, 0.04 * size) / size;
  for (let l = 1; l <= parts.count; l += 1) {
    if (high[l] <= limit) continue;
    const long = Math.max(parts.x1[l] - parts.x0[l], parts.y1[l] - parts.y0[l]) + 1;
    const along = long > 0.25 * size && parts.area[l] < 0.4 * long * (0.07 * size + 4);
    if (high[l] > slack || (low[l] > 1 && !along)) state[l] = 1;
  }
  const { taken, hChar } = pageLinePieces(c, parts, state);
  const page = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (free[i] && state[parts.labels[i]] === 1) page[i] = 1;
  // Where a page stroke meets the outline, the outline stays with it.
  const reach = Math.max(2, Math.round(w / 260));
  const stampInk = new Uint8Array(n);
  const cx = shape.cx - c.x0;
  const cy = shape.cy - c.y0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!ink[i] || page[i]) continue;
      if (free[i]) {
        stampInk[i] = 1;
        continue;
      }
      if (level[i] > slack) continue;
      // Straight outwards from here: page ink there means a page stroke crosses the outline.
      const out = 1 + 4 / size + Math.max(0, limit - level[i]);
      const ox = Math.round(cx + (x - cx) * out);
      const oy = Math.round(cy + (y - cy) * out);
      let touches = ox >= 0 && oy >= 0 && ox < w && oy < h && page[oy * w + ox] === 1;
      for (let yy = Math.max(0, y - reach); yy <= Math.min(h - 1, y + reach) && !touches; yy += 1) {
        for (let xx = Math.max(0, x - reach); xx <= Math.min(w - 1, x + reach) && !touches; xx += 1) touches = page[yy * w + xx] === 1;
      }
      if (!touches) stampInk[i] = 1;
    }
  }
  for (let i = 0; i < n; i += 1) if (ink[i] && !stampInk[i]) page[i] = 1;
  // Where print runs into the outline, everything within a letter of the meeting
  // point stays: a letter that touches the stamp must not lose a stroke.
  const keep = Math.round(Math.min(0.45 * size, Math.max(reach, 1.2 * hChar, 0.33 * size)));
  let crossings = 0;
  const sectors = 240;
  const met = new Uint8Array(sectors);
  const sectorAt = (x, y) => Math.floor(((Math.atan2(y - cy, x - cx) / Math.PI + 1) / 2) * sectors) % sectors;
  const near = new Uint8Array(n);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!page[i] || level[i] <= slack || level[i] > slack + 2.5 / size) continue;
      const l = parts.labels[i];
      if (!l || parts.y1[l] - parts.y0[l] + 1 < 0.4 * hChar) continue;
      // Only print that really reaches the line: ink on both sides of this point.
      const f = 1 - 5 / size;
      const j = Math.round(cy + (y - cy) * f) * w + Math.round(cx + (x - cx) * f);
      if (!ink[j]) continue;
      crossings += 1;
      met[sectorAt(x, y)] = 1;
      for (let yy = Math.max(0, y - keep); yy <= Math.min(h - 1, y + keep); yy += 1) {
        for (let xx = Math.max(0, x - keep); xx <= Math.min(w - 1, x + keep); xx += 1) {
          if ((xx - x) ** 2 + (yy - y) ** 2 <= keep * keep) near[yy * w + xx] = 1;
        }
      }
    }
  }
  // A rule that touches the outline can hide the meeting itself: follow the places
  // next to a meeting where the line is much thicker than elsewhere.
  if (crossings) {
    const thick = new Uint32Array(sectors);
    const count = new Uint32Array(sectors);
    for (let i = 0; i < n; i += 1) {
      if (level[i] < 1 + 2 / size || level[i] > 1.12) continue;
      const x = i % w;
      const q = sectorAt(x, (i - x) / w);
      count[q] += 1;
      if (ink[i]) thick[q] += 1;
    }
    const share = Array.from(thick, (v, q) => (count[q] ? v / count[q] : 0));
    const usual = percentile(share, 0.4);
    for (const step of [1, -1]) {
      for (let k = 0; k < 2 * sectors; k += 1) {
        const q = (((k * step) % sectors) + sectors) % sectors;
        if (!met[q] && met[(q - step + sectors) % sectors] && share[q] > usual + 0.1) met[q] = 2;
      }
    }
    for (let i = 0; i < n; i += 1) {
      const x = i % w;
      if (stampInk[i] && Math.abs(level[i] - 1) < 0.12 && met[sectorAt(x, (i - x) / w)] === 2) near[i] = 1;
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (!near[i] || !stampInk[i]) continue;
    stampInk[i] = 0;
    page[i] = 1;
  }
  return { page, stampInk, pageLines: taken + crossings, slack };
}

/** Marks in another ink that stand alone inside the stamp (a stamped number): [labels]. */
function loneMarks(c, parts, isPage) {
  const { n, level, w, size } = c;
  const inside = new Uint8Array(parts.count + 1).fill(1);
  for (let i = 0; i < n; i += 1) if (parts.labels[i] && level[i] > 0.97) inside[parts.labels[i]] = 0;
  const tall = (l) => parts.y1[l] - parts.y0[l] + 1;
  // Follow the lines of the page into the stamp, from mark to mark: a letter in the
  // middle of the stamp belongs to the page when its neighbours lead out of it.
  const marks = [];
  for (let l = 1; l <= parts.count; l += 1) if (isPage(l) && parts.area[l] >= 6) marks.push(l);
  const near = (k, l) => {
    const height = Math.max(tall(k), tall(l));
    const reach = 1.2 * Math.max(height, 0.1 * size);
    const gapX = Math.max(parts.x0[l] - parts.x1[k], parts.x0[k] - parts.x1[l]);
    const gapY = Math.max(parts.y0[l] - parts.y1[k], parts.y0[k] - parts.y1[l]);
    return (gapX < reach && gapY < 0) || (gapX < 0.3 * height && gapY < 0.4 * height); // on the same line, or a pulli, comma or vowel sign beside it
  };
  const queue = marks.filter((l) => !inside[l] && parts.x1[l] - parts.x0[l] <= 0.5 * w);
  const linked = new Set(queue);
  while (queue.length) {
    const k = queue.pop();
    for (const l of marks) {
      if (linked.has(l) || !inside[l] || !near(k, l)) continue;
      linked.add(l);
      queue.push(l);
    }
  }
  const out = marks.filter((l) => inside[l] && !linked.has(l));
  return out;
}

// ---------------------------------------------------------------------------
// Restoring the paper

/**
 * How far the paper lies below its brightest points (`bg`), and how much its grain
 * varies. Measured beside the stamp, so that grain is neither taken for a trace of
 * stamp ink nor smoothed away.
 */
function paperGrain(c) {
  const { n, grey, bg, ink, level } = c;
  const counts = new Uint32Array(256);
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    if (ink[i] || level[i] < 1.05 || level[i] > 1.6) continue;
    counts[Math.max(0, bg[i] - grey[i])] += 1;
    total += 1;
  }
  const at = (share) => {
    let sum = 0;
    for (let d = 0; d < 256; d += 1) {
      sum += counts[d];
      if (sum >= share * total) return d;
    }
    return 0;
  };
  if (total < 50) return { depth: 0, spread: 1 };
  const depth = at(0.5);
  return { depth, spread: Math.max(1, (depth - at(0.16) + at(0.75) - depth) / 1.67) };
}

/** Fill the marked pixels with the local paper: its tone, and grain copied from beside the stamp. */
function restorePaper(c, change, grain) {
  const { w, h, n, grey, bg, ink } = c;
  const clean = new Uint8Array(n);
  const deepest = Math.max(c.cut * 0.5, grain.depth + 3 * grain.spread);
  for (let i = 0; i < n; i += 1) if (!change[i] && !ink[i] && bg[i] - grey[i] < deepest) clean[i] = 1;
  const out = Uint8Array.from(grey);
  const block = 12;
  let seed = 20250101;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let by = 0; by < h; by += block) {
    for (let bx = 0; bx < w; bx += block) {
      let needed = false;
      for (let y = by; y < Math.min(h, by + block) && !needed; y += 1) for (let x = bx; x < Math.min(w, bx + block) && !needed; x += 1) needed = change[y * w + x] === 1;
      if (!needed) continue;
      // The cleanest of some nearby patches lends its grain.
      let best = null;
      for (let k = 0; k < 24 && !(best && best.share > 0.98); k += 1) {
        const sx = Math.floor(random() * Math.max(1, w - block));
        const sy = Math.floor(random() * Math.max(1, h - block));
        let good = 0;
        for (let y = 0; y < block; y += 2) for (let x = 0; x < block; x += 2) if (sy + y < h && sx + x < w && clean[(sy + y) * w + sx + x]) good += 1;
        const share = good / (Math.ceil(block / 2) ** 2);
        if (!best || share > best.share) best = { sx, sy, share };
      }
      for (let y = by; y < Math.min(h, by + block); y += 1) {
        for (let x = bx; x < Math.min(w, bx + block); x += 1) {
          const i = y * w + x;
          if (!change[i]) continue;
          const j = Math.min(h - 1, best.sy + y - by) * w + Math.min(w - 1, best.sx + x - bx);
          out[i] = Math.max(0, Math.min(255, bg[i] + (clean[j] ? grey[j] - bg[j] : -grain.depth)));
        }
      }
    }
  }
  return out;
}

/**
 * Take one stamp off. `approved`: the user asked for it, so marks of another ink
 * that stand alone inside the stamp go too.
 */
function takeOff(img, rgb, width, height, stamp, approved) {
  const c = cutOut(img, width, height, stamp.shape);
  const { w, h, n, x0, y0, grey, bg, level, ink, size } = c;
  let split = stamp.hue !== null && stamp.colourDiffers ? separateByColour(c, rgb, width, stamp.hue) : null;
  const byColour = Boolean(split);
  let lone = 0;
  if (split) {
    if (stamp.shape.kind !== 'box') followOutline({ ...c, ink: split.stampInk }, stamp.shape);
    const marks = loneMarks(c, split.parts, split.isPage);
    if (approved) {
      const gone = new Set(marks);
      for (let i = 0; i < n; i += 1) {
        if (split.page[i] && gone.has(split.parts.labels[i])) {
          split.page[i] = 0;
          split.stampInk[i] = 1;
        }
      }
    } else lone = marks.length;
  } else split = separateByShape(c, stamp.shape);
  const { page, stampInk } = split;

  // Page ink and the pixel beside it are never touched.
  const guard = new Uint8Array(n);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!page[y * w + x]) continue;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy += 1) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx += 1) guard[yy * w + xx] = 1;
    }
  }
  // The soft rim of the stamp's strokes.
  const rim = new Uint8Array(n);
  for (let y = 2; y < h - 2; y += 1) {
    for (let x = 2; x < w - 2; x += 1) {
      if (!stampInk[y * w + x]) continue;
      for (let yy = y - 2; yy <= y + 2; yy += 1) for (let xx = x - 2; xx <= x + 2; xx += 1) rim[yy * w + xx] = 1;
    }
  }
  const grain = paperGrain(c);
  const trace = Math.max(3, grain.depth + 2 * grain.spread);
  const change = new Uint8Array(n);
  const limit = (split.slack ?? 1 + Math.max(4, 0.03 * size) / size) + 2 / size;
  let inside = 0;
  let removed = 0;
  for (let i = 0; i < n; i += 1) {
    if (level[i] > limit) continue;
    if (ink[i]) inside += 1;
    if (page[i] || (guard[i] && !stampInk[i])) continue;
    // The stamp's ink, and any trace of it that is darker than paper.
    if (stampInk[i] || ((level[i] <= 1 || rim[i]) && bg[i] - grey[i] > trace)) {
      change[i] = 1;
      if (ink[i]) removed += 1;
    }
  }
  const restored = restorePaper(c, change, grain);

  // Checks: the paper must match its surroundings, page ink must be untouched.
  const near = { sum: 0, n: 0 };
  const filled = { sum: 0, n: 0 };
  let pageTouched = 0;
  for (let i = 0; i < n; i += 1) {
    if (change[i]) {
      filled.sum += restored[i] - bg[i];
      filled.n += 1;
      if (page[i]) pageTouched += 1;
    } else if (!ink[i] && !guard[i] && level[i] > limit && level[i] < 1.5) {
      near.sum += grey[i] - bg[i];
      near.n += 1;
    }
  }
  const paperShift = filled.n && near.n ? Math.abs(filled.sum / filled.n - near.sum / near.n) : 0;
  const share = inside ? removed / inside : 0;
  let problem = null;
  if (!filled.n) problem = 'no stamp ink is left on the finished page';
  else if (pageTouched) problem = 'page ink would be changed';
  else if (share < STAMP_LIMITS.minInkRemoved) problem = 'most of its ink cannot be told apart from the page';
  else if (paperShift > STAMP_LIMITS.maxPaperShift) problem = 'the restored paper would show as a patch';
  return {
    problem,
    byColour,
    lone,
    share,
    paperShift,
    pageLines: split.pageLines ?? 0,
    apply(out, mask) {
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          if (!change[i]) continue;
          const j = (y0 + y) * width + x0 + x;
          out[j] = restored[i];
          mask[j] = 1;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------

function buildOverlay(items, width, height, side) {
  const f = Math.min(1, side / Math.max(width, height));
  const w = Math.max(1, Math.round(width * f));
  const h = Math.max(1, Math.round(height * f));
  const rgba = new Uint8Array(w * h * 4);
  for (const { shape, status } of items) {
    const small = { ...shape, cx: shape.cx * f, cy: shape.cy * f, a: shape.a * f, b: shape.b * f };
    const size = Math.min(small.a, small.b);
    const [ax, ay, bx, by] = outlineBox(small, 1 + 8 / size, w, h);
    const colour = COLOURS[status === 'removed' ? 'removed' : status === 'review' ? 'review' : 'kept'];
    for (let y = ay; y <= by; y += 1) {
      for (let x = ax; x <= bx; x += 1) {
        const away = (outlineLevel(small, x, y) - 1) * size;
        if (away > 6) continue;
        const o = (y * w + x) * 4;
        rgba.set(colour, o);
        rgba[o + 3] = away > 3 ? 235 : 36;
      }
    }
  }
  return { rgba, width: w, height: h };
}

const ENDINGS = {
  auto: 'Removed automatically: the evidence is clear and the checks passed.',
  approved: 'Removed because you approved it.',
};

/**
 * @param {object} p  img: the finished grey page; rgb: the same page in colour, for ink
 *                    colours; width, height; pageRef, pageEvaluation: Phase 2 reference and
 *                    how `img` scored against it; decisions: [{ bbox, action }] by the user,
 *                    action 'remove' | 'keep'; found: a detection result to use (tests)
 * @returns {Promise<{ changed: boolean, img: Uint8Array, mask: Uint8Array|null, report: object, overlay: object|null, evaluation?: object }>}
 */
export async function removeStamps({ img, rgb, width, height, pageRef = null, pageEvaluation = null, decisions = [], overlaySide = 1600, found = null }) {
  const t0 = Date.now();
  const { stamps } = found ?? (await detectStamps({ rgb, width, height }));
  if (!stamps.length) return { changed: false, img, mask: null, overlay: null, report: makeReport('No stamp was found on this page.', { ms: Date.now() - t0 }) };

  const items = stamps.map((s) => {
    const decision = decisions.find((d) => sameSpot(d.bbox, s.bbox))?.action ?? null;
    const wanted = decision ? decision === 'remove' : s.confidence === 'high';
    return { stamp: s, shape: s.shape, decision, wanted, status: wanted ? 'removed' : decision === 'keep' || s.confidence === 'low' ? 'kept' : 'review', result: null, problem: null };
  });
  for (const item of items.filter((i) => i.wanted)) {
    item.result = takeOff(img, rgb, width, height, item.stamp, item.decision === 'remove');
    if (!item.result.problem && item.decision !== 'remove' && item.result.pageLines) {
      item.status = 'review';
      item.stamp = { ...item.stamp, confidence: 'medium', doubts: [...item.stamp.doubts, 'print of the page touches or runs under it in the same ink, so a stroke could be lost'] };
    }
    if (item.result.problem) {
      item.problem = item.result.problem;
      item.status = 'kept';
    }
  }

  // The finished page once more against the original, without the stamp's own ink.
  let out = img;
  let mask = null;
  let checks = null;
  let evaluation = null;
  let reverted = false;
  while (items.some((i) => i.status === 'removed')) {
    out = Uint8Array.from(img);
    mask = new Uint8Array(img.length);
    for (const i of items) if (i.status === 'removed') i.result.apply(out, mask);
    checks = { dimensionsKept: out.length === width * height, textPreserved: 1, readabilityRatio: 1, pageInkChanged: 0 };
    for (const i of items) if (i.status === 'removed') checks.paperShift = Math.max(checks.paperShift ?? 0, Math.round(i.result.paperShift * 10) / 10);
    let problem = null;
    if (pageRef?.hasInk) {
      const inkMid = Uint8Array.from(pageRef.inkMid);
      const faint = Uint8Array.from(pageRef.faint);
      let { inkCount, faintCount } = pageRef;
      for (let i = 0; i < mask.length; i += 1) {
        if (!mask[i]) continue;
        if (inkMid[i]) {
          inkMid[i] = 0;
          inkCount -= 1;
        }
        if (faint[i]) {
          faint[i] = 0;
          faintCount -= 1;
        }
      }
      if (inkCount > 200) {
        const ref = { ...pageRef, inkMid, faint, inkCount, faintCount };
        const before = evaluateOutput(ref, img);
        evaluation = evaluateOutput(ref, out);
        checks.textPreserved = before.recall ? Math.min(1, evaluation.recall / before.recall) : 1;
        checks.readabilityRatio = before.after ? evaluation.after / before.after : 1;
        if (checks.textPreserved < STAMP_LIMITS.minTextPreserved) problem = 'text beside the stamp would be lost';
        else if (pageEvaluation?.pass && before.pass && !evaluation.pass) problem = `compared with the original page, ${evaluation.reasons[0]}`;
      }
    }
    if (!problem) break;
    // Put back the largest removal and look again.
    const back = items.filter((i) => i.status === 'removed').sort((p, q) => q.shape.a * q.shape.b - p.shape.a * p.shape.b)[0];
    back.status = 'kept';
    back.problem = problem;
    reverted = true;
    out = img;
    mask = null;
    evaluation = null;
  }

  const count = (status) => items.filter((i) => i.status === status).length;
  const detections = items.map(({ stamp: s, decision, status, problem, result }) => {
    const notes = [];
    let outcome;
    if (status === 'removed') {
      outcome = ENDINGS[decision === 'remove' ? 'approved' : 'auto'];
      if (result.lone) notes.push('A number or mark in another ink inside the stamp was left, because it may belong to the page. Approve the removal to take it off too.');
      if (result.pageLines) notes.push('Print that runs under the stamp was kept, so parts of the stamp may remain there.');
    } else if (problem) outcome = `Not removed: ${problem}.`;
    else if (decision === 'keep') outcome = 'Kept because you rejected its removal.';
    else if (status === 'review') outcome = 'Waiting for your decision: nothing was removed.';
    else outcome = 'Kept: it is probably part of the original page.';
    return {
      id: `s${Math.round((s.bbox[0] + s.bbox[2]) / 2)}-${Math.round((s.bbox[1] + s.bbox[3]) / 2)}`,
      kind: s.kind,
      label: `${s.faded ? 'Faded ' : ''}${s.faded ? LABELS[s.kind].toLowerCase() : LABELS[s.kind]}`,
      bbox: s.bbox,
      confidence: s.confidence,
      reason: sentence(s.reasons.join('; ')),
      doubt: sentence(s.doubts.join('; ')),
      decision,
      status,
      outcome,
      notes,
      method: status === 'removed' ? (result.byColour ? 'Separated by ink colour' : 'Separated by shape') : null,
      inkRemoved: status === 'removed' ? Math.round(result.share * 100) / 100 : null,
    };
  });
  const removedCount = count('removed');
  const summary = sentence([
    removedCount && `${plural(removedCount, 'stamp')} removed`,
    count('review') && `${plural(count('review'), 'possible stamp')} waiting for your decision`,
    count('kept') && `${plural(count('kept'), 'stamp-like mark')} kept`,
  ].filter(Boolean).join('; '));
  return {
    changed: removedCount > 0,
    img: out,
    mask,
    evaluation,
    overlay: buildOverlay(items, width, height, overlaySide),
    report: makeReport(summary, {
      applied: removedCount > 0,
      reverted: reverted || (items.some((i) => i.problem) && !removedCount),
      detections,
      removedCount,
      reviewCount: count('review'),
      keptCount: count('kept'),
      checks: removedCount ? checks : null,
      ms: Date.now() - t0,
    }),
  };
}
