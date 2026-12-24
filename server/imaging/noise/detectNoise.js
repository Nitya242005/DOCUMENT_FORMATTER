import { clamp, composeBackground, estimateBackgroundGrid, upsampleGrid } from '../ops.js';
import { boxBlur, integralMask, labelComponents, rectCount } from '../edges/morphology.js';

/**
 * Noise detection (Phase 4), working on the enhanced grey page.
 *
 * The page is split into connected marks relative to its *local* paper level.
 * Marks shaped and sized like letters form the text; every other mark is then
 * judged by where it lies (distance to text, on a text line or not), how it
 * compares with the page's own dots (pulli, full stops) and what surrounds it
 * (rows of dots, clusters, pictures). Size alone never decides. A mark that
 * cannot be called noise with confidence goes to `kept` and is not changed.
 */
export const NOISE_TYPES = Object.freeze({
  'isolated-dot': 'Isolated dots',
  blot: 'Ink spots away from the text',
  'edge-mark': 'Stray marks along the page edges',
  'between-lines': 'Marks between text lines',
  'fine-speck': 'Fine specks beside text',
  scratch: 'Scratches and hairlines',
  'white-spot': 'White spots inside dark areas',
  background: 'Background grain and patches',
});

/** Distance (in thirds of a pixel, capped) from every pixel to the nearest set pixel. */
export function distanceMap(mask, w, h) {
  const CAP = 60000;
  const d = new Uint16Array(w * h);
  for (let i = 0; i < d.length; i += 1) d[i] = mask[i] ? 0 : CAP;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      let v = d[i];
      if (!v) continue;
      if (x && d[i - 1] + 3 < v) v = d[i - 1] + 3;
      if (y) {
        const u = i - w;
        if (d[u] + 3 < v) v = d[u] + 3;
        if (x && d[u - 1] + 4 < v) v = d[u - 1] + 4;
        if (x < w - 1 && d[u + 1] + 4 < v) v = d[u + 1] + 4;
      }
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y -= 1) {
    for (let x = w - 1; x >= 0; x -= 1) {
      const i = y * w + x;
      let v = d[i];
      if (!v) continue;
      if (x < w - 1 && d[i + 1] + 3 < v) v = d[i + 1] + 3;
      if (y < h - 1) {
        const u = i + w;
        if (d[u] + 3 < v) v = d[u] + 3;
        if (x < w - 1 && d[u + 1] + 4 < v) v = d[u + 1] + 4;
        if (x && d[u - 1] + 4 < v) v = d[u - 1] + 4;
      }
      d[i] = v;
    }
  }
  return d;
}

/** Median and robust spread of a sample. */
function robust(values) {
  if (!values.length) return { median: 0, sigma: 0 };
  const s = Float64Array.from(values).sort();
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const m = at(0.5);
  return { median: m, sigma: Math.max(m - at(0.16), (at(0.75) - m) / 0.674) };
}

function weightedMedian(pairs) {
  if (!pairs.length) return 0;
  pairs.sort((a, b) => a[0] - b[0]);
  const total = pairs.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  for (const [v, weight] of pairs) {
    acc += weight;
    if (acc >= total / 2) return v;
  }
  return pairs[pairs.length - 1][0];
}

/** Median horizontal run length inside the letters. */
function strokeWidthOf(w, h, isText, labels) {
  const hist = new Float64Array(200);
  let total = 0;
  for (let y = 0; y < h; y += 2) {
    let run = 0;
    for (let x = 0; x <= w; x += 1) {
      if (x < w && isText[labels[y * w + x]]) run += 1;
      else if (run) {
        hist[Math.min(199, run)] += 1;
        total += 1;
        run = 0;
      }
    }
  }
  let acc = 0;
  for (let i = 1; i < 200; i += 1) {
    acc += hist[i];
    if (acc >= total * 0.5) return i;
  }
  return 3;
}

/** Grid index of small marks, for questions about neighbours. */
function markIndex(marks, cell) {
  const map = new Map();
  for (const m of marks) {
    const k = `${Math.floor(m.cx / cell)},${Math.floor(m.cy / cell)}`;
    if (map.has(k)) map.get(k).push(m);
    else map.set(k, [m]);
  }
  return (cx, cy, rx, ry = rx) => {
    const out = [];
    for (let gy = Math.floor((cy - ry) / cell); gy <= Math.floor((cy + ry) / cell); gy += 1) {
      for (let gx = Math.floor((cx - rx) / cell); gx <= Math.floor((cx + rx) / cell); gx += 1) {
        for (const m of map.get(`${gx},${gy}`) ?? []) if (Math.abs(m.cx - cx) <= rx && Math.abs(m.cy - cy) <= ry) out.push(m);
      }
    }
    return out;
  };
}

/**
 * Runs of similar-sized marks side by side: words. They reveal writing of any
 * size (a small imprint under a large title, footnotes, the text of a stamp),
 * which one page-wide letter height would mistake for specks.
 * Returns each mark's local letter height, 0 where it is not part of a word.
 */
function findWords(c, hPage, minHeight) {
  const { count, x0, y0, x1, y1 } = c;
  const list = [];
  for (let l = 1; l <= count; l += 1) {
    const ch = y1[l] - y0[l] + 1;
    if (ch >= minHeight && ch <= 3 * hPage) list.push({ l, cx: (x0[l] + x1[l]) / 2, cy: (y0[l] + y1[l]) / 2, h: ch });
  }
  const near = markIndex(list, Math.max(16, hPage));
  const parent = new Int32Array(count + 1).map((_, i) => i);
  const find = (a) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  for (const m of list) {
    const reach = (x1[m.l] - x0[m.l]) / 2 + 4 * m.h;
    for (const o of near(m.cx, m.cy, reach, 0.6 * m.h)) {
      if (o.l <= m.l || o.h > 1.8 * m.h || m.h > 1.8 * o.h) continue;
      const gap = Math.max(x0[m.l], x0[o.l]) - Math.min(x1[m.l], x1[o.l]);
      const overlap = Math.min(y1[m.l], y1[o.l]) - Math.max(y0[m.l], y0[o.l]) + 1;
      if (gap <= 1.2 * Math.max(m.h, o.h) && gap > -0.5 * Math.min(m.h, o.h) && overlap >= 0.5 * Math.min(m.h, o.h)) parent[find(m.l)] = find(o.l);
    }
  }
  const groups = new Map();
  for (const m of list) {
    const r = find(m.l);
    if (groups.has(r)) groups.get(r).push(m);
    else groups.set(r, [m]);
  }
  const local = new Float64Array(count + 1);
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const hs = g.map((m) => m.h).sort((a, b) => a - b);
    for (const m of g) local[m.l] = hs[hs.length >> 1];
  }
  return local;
}

/** How straight a component is: RMS distance to its main axis, and that axis' angle. */
function lineFit(l, c, w) {
  let n = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let y = c.y0[l]; y <= c.y1[l]; y += 1) {
    for (let x = c.x0[l]; x <= c.x1[l]; x += 1) {
      if (c.labels[y * w + x] !== l) continue;
      const dx = x - c.x0[l];
      const dy = y - c.y0[l];
      n += 1;
      sx += dx;
      sy += dy;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
  }
  const vx = sxx / n - (sx / n) ** 2;
  const vy = syy / n - (sy / n) ** 2;
  const cov = sxy / n - (sx * sy) / (n * n);
  const root = Math.sqrt(((vx - vy) / 2) ** 2 + cov * cov);
  return {
    rms: Math.sqrt(Math.max(0, (vx + vy) / 2 - root)),
    angle: Math.abs((0.5 * Math.atan2(2 * cov, vx - vy) * 180) / Math.PI),
  };
}

/**
 * Tiny light holes deep inside solid dark areas. The dark ring required around
 * a hole is wider than a stroke, so the counter of a letter never qualifies.
 */
function findWhiteSpots({ img, bg, w, h, inkDepth, stroke }) {
  const n = w * h;
  const hole = new Uint8Array(n);
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (bg[i] - img[i] > 0.7 * inkDepth) solid[i] = 1;
    else hole[i] = 1;
  }
  const sat = integralMask(solid, w, h);
  const c = labelComponents(hole, w, h);
  const maxSide = Math.max(2, Math.round(0.9 * stroke));
  const ring = Math.max(4, Math.round(1.6 * stroke));
  const spots = [];
  for (let l = 1; l <= c.count; l += 1) {
    const { x0, y0, x1, y1, area } = c;
    if (x1[l] - x0[l] >= maxSide || y1[l] - y0[l] >= maxSide) continue;
    const a = x0[l] - ring;
    const b = y0[l] - ring;
    const e = x1[l] + ring;
    const f = y1[l] + ring;
    if (a < 0 || b < 0 || e >= w || f >= h) continue;
    if (rectCount(sat, w, h, a, b, e, f) < 0.97 * ((e - a + 1) * (f - b + 1) - area[l])) continue;
    spots.push({ area: area[l], bbox: [x0[l], y0[l], x1[l], y1[l]] });
  }
  return spots;
}

/** Faint but coherent structure (pencil notes, show-through, pale strokes), which is not grain. */
function faintStructure({ img, bg, dist, w, h, hChar, step }) {
  const n = w * h;
  const depth = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) depth[i] = clamp(128 + bg[i] - img[i], 0, 255);
  const smooth = boxBlur(depth, w, h, 2);
  const values = [];
  for (let i = 0; i < n; i += step) if (dist[i] > 24) values.push(-smooth[i]);
  const s = robust(values);
  const cut = -s.median + Math.max(3, 3.2 * s.sigma);
  const over = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (smooth[i] > cut) over[i] = 1;
  const c = labelComponents(over, w, h);
  const minArea = Math.max(24, 0.06 * hChar * hChar);
  for (let i = 0; i < n; i += 1) if (over[i] && c.area[c.labels[i]] < minArea) over[i] = 0;
  return over;
}

/** Local paper level and overall paper statistics. */
async function measurePaper(img, w, h) {
  const grid = await estimateBackgroundGrid(img, w, h);
  const bg = await upsampleGrid(composeBackground(grid, 0.15), grid.gw, grid.gh, w, h);
  const n = w * h;
  const step = Math.max(1, Math.floor(n / 60000)) | 1;
  const residuals = [];
  const levels = [];
  for (let i = 0; i < n; i += step) {
    levels.push(bg[i]);
    if (img[i] > bg[i] * 0.8) residuals.push(img[i] - bg[i]);
  }
  levels.sort((a, b) => a - b);
  const at = (p) => levels[Math.floor(p * (levels.length - 1))];
  return { bg, step, paper: { level: at(0.5), unevenness: at(0.95) - at(0.05), grain: robust(residuals).sigma } };
}

/**
 * @param {object} p  img: enhanced page (grey), width, height, flags: Phase 2 page flags
 * @returns the plan used by cleanNoise
 */
export async function detectNoise({ img, width: w, height: h, flags = {} }) {
  const n = w * h;
  const { bg, step, paper } = await measurePaper(img, w, h);

  // Marks are darker than the local paper by a clear margin. The margin is
  // lenient so that a faint letter counts as one letter, not as crumbs.
  const threshold = clamp(3.5 * paper.grain, 12, 45);
  const mask = new Uint8Array(n);
  let inkN = 0;
  for (let i = 0; i < n; i += 1) {
    if (img[i] < bg[i] - threshold) {
      mask[i] = 1;
      inkN += 1;
    }
  }
  const base = { width: w, height: h, img, bg, paper, threshold, marks: [], kept: [], spots: [] };
  // No writing, or no paper to speak of (a solid dark cover or a failed scan).
  if (inkN < 40 || paper.level < 110) return { ...base, blank: true };
  const comps = labelComponents(mask, w, h);
  const { labels, count, area, x0, y0, x1, y1 } = comps;
  const bw = (l) => x1[l] - x0[l] + 1;
  const bh = (l) => y1[l] - y0[l] + 1;
  const bbox = (l) => [x0[l], y0[l], x1[l], y1[l]];
  const mass = new Float64Array(count + 1);
  for (let i = 0; i < n; i += 1) if (labels[i]) mass[labels[i]] += bg[i] - img[i];

  // Letter height, weighted by ink so that thousands of specks cannot lower it.
  const heights = [];
  for (let l = 1; l <= count; l += 1) if (area[l] >= 8 && bh(l) >= 5 && bh(l) < 0.12 * h && bw(l) < 0.3 * w) heights.push([bh(l), area[l]]);
  const hChar = weightedMedian(heights);
  if (hChar < 6) return { ...base, blank: true };

  // Text: words of any size, letter-sized marks, and everything larger (rules, pictures).
  const local = findWords(comps, hChar, Math.max(7, 0.2 * hChar));
  const inWord = Uint8Array.from(local, (v) => (v > 0 ? 1 : 0));
  const isText = new Uint8Array(count + 1);
  const isSmall = new Uint8Array(count + 1);
  for (let l = 1; l <= count; l += 1) {
    if (local[l] || Math.max(bw(l), bh(l)) > 0.62 * hChar) isText[l] = 1;
    else isSmall[l] = 1;
    if (!local[l]) local[l] = Math.min(hChar, Math.max(bh(l), 0.6 * hChar));
  }
  // The smallest writing on the page: a lone mark near this size may be a letter or digit.
  const wordHeights = [];
  for (let l = 1; l <= count; l += 1) if (isText[l] && bh(l) <= 3 * hChar) wordHeights.push(local[l]);
  wordHeights.sort((a, b) => a - b);
  const hSmall = Math.min(hChar, wordHeights[Math.floor(wordHeights.length * 0.1)] ?? hChar);
  const stroke = strokeWidthOf(w, h, isText, labels);
  const depths = [];
  for (let i = 0; i < n; i += 7) if (isText[labels[i]]) depths.push(bg[i] - img[i]);
  depths.sort((a, b) => a - b);
  const inkDepth = depths[Math.floor(depths.length * 0.6)] ?? 0;

  // Scratches: thin, long, straight, and touching nothing.
  const marks = [];
  const kept = [];
  for (let l = 1; l <= count; l += 1) {
    if (!isText[l]) continue;
    const len = Math.hypot(bw(l), bh(l));
    if (len < 2.5 * hChar) continue;
    const thick = area[l] / Math.max(bw(l), bh(l));
    if (thick > Math.max(2, 0.6 * stroke)) continue;
    const fit = lineFit(l, comps, w);
    if (fit.rms > Math.max(1.2, 0.006 * len)) continue;
    const pale = mass[l] / area[l] < 0.75 * inkDepth;
    const nearAxis = Math.min(fit.angle, Math.abs(90 - fit.angle)) < 3;
    const spansPage = bh(l) > 0.6 * h || bw(l) > 0.6 * w;
    // A level or upright line is probably printed (rule, underline, table edge).
    const noise = nearAxis ? pale && spansPage && thick <= 2 : pale || thick <= Math.max(1.6, 0.45 * stroke);
    if (noise) marks.push({ l, type: 'scratch', area: area[l], bbox: bbox(l) });
    else if (!nearAxis) kept.push({ l, reason: 'a straight line that may have been drawn by hand', bbox: bbox(l) });
  }
  const removeLabel = new Uint8Array(count + 1);
  for (const m of marks) {
    removeLabel[m.l] = 1;
    isText[m.l] = 0;
  }

  // Where the text is: distance to it, and the bands of its lines.
  const textMask = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (isText[labels[i]]) textMask[i] = 1;
  const dist = distanceMap(textMask, w, h);
  const band = new Uint8Array(n); // on a line, within a word space
  const wide = new Uint8Array(n); // on a line, up to three letters from its end
  const rows = []; // [top, bottom, left, right] of every letter, for "text on both sides"
  const pictures = [];
  let textCount = 0;
  const letters = [];
  for (let l = 1; l <= count; l += 1) {
    if (isText[l] && bh(l) >= 0.45 * local[l] && bh(l) <= 2 * hChar) letters.push({ l, cx: (x0[l] + x1[l]) / 2, cy: (y0[l] + y1[l]) / 2, h: bh(l) });
  }
  const lettersNear = markIndex(letters, Math.max(16, 2 * hChar));
  for (let l = 1; l <= count; l += 1) {
    if (!isText[l]) continue;
    // Pictures, crests, stamps, boxes; a frame around the whole page is none of these.
    if (Math.min(bw(l), bh(l)) > 2.2 * hChar && bw(l) < 0.7 * w && bh(l) < 0.7 * h && area[l] > 0.04 * bw(l) * bh(l)) pictures.push(l);
    if (bh(l) > 3.5 * hChar) continue;
    const hl = local[l];
    if (bh(l) < 0.45 * hl) continue;
    textCount += 1;
    // The line reaches as high and as low as the letters around this one ("?" and
    // vowel signs come in parts that alone would make the line look too narrow).
    let lineTop = y0[l];
    let lineBottom = y1[l];
    const cy = (y0[l] + y1[l]) / 2;
    for (const o of lettersNear((x0[l] + x1[l]) / 2, cy, 4 * hl, 0.8 * hl)) {
      const overlap = Math.min(y1[l], y1[o.l]) - Math.max(y0[l], y0[o.l]) + 1;
      if (local[o.l] > 1.5 * hl || overlap < 0.5 * Math.min(o.h, bh(l))) continue;
      lineTop = Math.min(lineTop, Math.max(y0[o.l], cy - hl));
      lineBottom = Math.max(lineBottom, Math.min(y1[o.l], cy + hl));
    }
    const top = Math.max(0, Math.round(lineTop - 0.12 * hl));
    const bottom = Math.min(h - 1, Math.round(lineBottom + 0.12 * hl));
    rows.push([top, bottom, x0[l], x1[l]]);
    for (const [target, reach] of [[band, 1.1 * hl], [wide, 3 * hChar]]) {
      const a = Math.max(0, Math.round(x0[l] - reach));
      const b = Math.min(w - 1, Math.round(x1[l] + reach));
      for (let y = top; y <= bottom; y += 1) target.fill(1, y * w + a, y * w + b + 1);
    }
  }

  const small = [];
  const byLabel = new Array(count + 1);
  for (let l = 1; l <= count; l += 1) {
    if (!isSmall[l]) continue;
    byLabel[l] = { l, area: area[l], cx: (x0[l] + x1[l]) / 2, cy: (y0[l] + y1[l]) / 2, w: bw(l), h: bh(l), gap: Infinity };
    small.push(byLabel[l]);
  }
  for (let i = 0; i < n; i += 1) {
    const m = byLabel[labels[i]];
    if (m && dist[i] / 3 < m.gap) m.gap = dist[i] / 3;
  }
  // Letter height of the writing nearest to each small mark.
  for (const m of small) {
    m.hl = hChar;
    if (m.gap > 1.2 * hChar) continue;
    const r = Math.ceil(m.gap) + 1;
    let best = Infinity;
    for (let y = Math.max(0, y0[m.l] - r); y <= Math.min(h - 1, y1[m.l] + r); y += 1) {
      for (let x = Math.max(0, x0[m.l] - r); x <= Math.min(w - 1, x1[m.l] + r); x += 1) {
        const l = labels[y * w + x];
        if (l && isText[l] && local[l] < best) best = local[l];
      }
    }
    if (best < Infinity) m.hl = best;
  }
  rows.sort((a, b) => a[0] - b[0]);
  const tallest = rows.reduce((t, r) => Math.max(t, r[1] - r[0]), 0);
  /** Is there writing on this row both to the left and to the right, at any distance? */
  const betweenText = (m) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] < m.cy - tallest) lo = mid + 1;
      else hi = mid;
    }
    let left = 0;
    let right = 0;
    for (; lo < rows.length && rows[lo][0] <= m.cy; lo += 1) {
      const [, bottom, a, b] = rows[lo];
      if (bottom < m.cy) continue;
      if (b < m.cx) left = 1;
      if (a > m.cx) right = 1;
      if (left && right) return true;
    }
    return false;
  };
  // The page's own dots: compact marks right beside letters, weighted by ink.
  const dots = small.filter((m) => {
    const long = Math.max(m.w, m.h);
    return m.gap < 0.45 * hChar && long <= 0.45 * hChar && long <= 1.8 * Math.min(m.w, m.h) && m.area >= 5 && m.area >= 0.5 * m.w * m.h;
  });
  const refDot = Math.max(dots.length >= 6 ? weightedMedian(dots.map((m) => [m.area, m.area])) : 0, 0.7 * stroke * stroke);

  const lowRes = Boolean(flags.lowResolution) || hChar < 16 || stroke < 2.5;
  const faded = Boolean(flags.faded) || inkDepth < 90;
  const textShare = (textCount * hChar * hChar) / n;
  const dense = textShare > 0.3 || (hChar < 24 && textShare > 0.2);
  const conservative = lowRes || faded || dense;

  const near = markIndex(small, Math.max(8, hChar));
  const inPicture = (m) => pictures.some((l) => m.cx >= x0[l] - hChar && m.cx <= x1[l] + hChar && m.cy >= y0[l] - hChar && m.cy <= y1[l] + hChar);
  /** Many crumbs along a text line may be the remains of worn or broken writing. */
  const wornWriting = (m, at) => wide[at] === 1 && near(m.cx, m.cy, 2 * hChar, 0.6 * hChar).filter((o) => o !== m && o.area >= 3).length >= 5;
  /**
   * A dot with a letter below it. The pulli of an open letter such as ட் stands
   * in the letter's open corner, far from any ink, and above its neighbours.
   */
  const aboveLetter = (m) => {
    if (m.area < 0.25 * refDot * Math.min(1, m.hl / hChar) ** 2) return false;
    const reach = Math.round(1.1 * hChar);
    const a = Math.max(0, Math.round(m.cx - 0.5 * hChar));
    const b = Math.min(w - 1, Math.round(m.cx + 0.5 * hChar));
    for (let y = y1[m.l] + 1; y <= Math.min(h - 1, y1[m.l] + reach); y += 1) {
      for (let x = a; x <= b; x += 1) if (textMask[y * w + x]) return true;
    }
    return false;
  };
  /** A row of crumbs with little above and below it: a faint line, or what is left of writing. */
  const inCrumbRow = (m) => {
    const strip = (dy) => near(m.cx, m.cy + dy, 2.5 * hChar, 0.3 * hChar).filter((o) => o.area >= 2).length;
    const own = strip(0);
    return own >= 7 && own >= 3 * Math.max(1, Math.min(strip(-0.75 * hChar), strip(0.75 * hChar)));
  };
  /** In line with the pieces of a broken printed rule or column line. */
  const rules = [];
  for (let l = 1; l <= count; l += 1) if (isText[l] && Math.min(bw(l), bh(l)) <= 0.3 * hChar && Math.max(bw(l), bh(l)) >= 0.6 * hChar) rules.push(l);
  const inBrokenRule = (m) => rules.some((l) => {
    const flat = bw(l) > bh(l);
    const off = flat ? Math.abs(m.cy - (y0[l] + y1[l]) / 2) : Math.abs(m.cx - (x0[l] + x1[l]) / 2);
    const away = flat ? Math.max(x0[l] - m.cx, m.cx - x1[l]) : Math.max(y0[l] - m.cy, m.cy - y1[l]);
    return off <= Math.max(1.5, 0.1 * hChar) && away <= 1.5 * hChar;
  });
  const crowd = (m) => near(m.cx, m.cy, 0.6 * hChar).filter((o) => o !== m && o.area >= 3).length;
  /** Similar marks evenly spaced on the same row: dotted leaders, "…", ruled dots. */
  const inDotRow = (m) => {
    if (m.area < 4) return false;
    const faint = m.area < 0.2 * refDot; // very small ones must stand close together
    const similar = near(m.cx, m.cy, (faint ? 1.2 : 5) * hChar, Math.max(1.5, 0.12 * hChar)).filter((o) => o !== m && o.area > 0.4 * m.area && o.area < 2.5 * m.area);
    const gaps = similar.map((o) => o.cx - m.cx);
    const tol = Math.max(2, 0.15 * hChar);
    return gaps.some((g) => Math.abs(g) > 1 && gaps.some((k) => Math.abs(k + g) <= tol || Math.abs(k - 2 * g) <= 1.5 * tol));
  };

  /**
   * Thickness of a mark: twice the largest distance from its inside to its outline. A pen or
   * type stroke is about `stroke` thick wherever it is; an ink spot is solid right through.
   */
  const thicknessOf = (l) => {
    const W = bw(l) + 2;
    const H = bh(l) + 2;
    const d = new Float32Array(W * H);
    for (let y = 0; y < H - 2; y += 1) for (let x = 0; x < W - 2; x += 1) if (labels[(y + y0[l]) * w + x + x0[l]] === l) d[(y + 1) * W + x + 1] = 1e9;
    for (let y = 1; y < H; y += 1) {
      for (let x = 1; x < W - 1; x += 1) {
        const i = y * W + x;
        if (d[i]) d[i] = Math.min(d[i], d[i - 1] + 3, d[i - W] + 3, d[i - W - 1] + 4, d[i - W + 1] + 4);
      }
    }
    let most = 0;
    for (let y = H - 2; y >= 0; y -= 1) {
      for (let x = W - 2; x >= 1; x -= 1) {
        const i = y * W + x;
        if (!d[i]) continue;
        d[i] = Math.min(d[i], d[i + 1] + 3, d[i + W] + 3, d[i + W + 1] + 4, d[i + W - 1] + 4);
        if (d[i] > most) most = d[i];
      }
    }
    return (2 * most) / 3;
  };
  /** A solid, compact spot clearly thicker than the writing's strokes: an ink spot, not a sign. */
  const solidSpot = (m) => m.area >= 0.55 * m.w * m.h && Math.max(m.w, m.h) <= 2.5 * Math.min(m.w, m.h)
    && thicknessOf(m.l) >= Math.max(4, 1.3 * stroke);

  /** ":" and ";": a second mark of the same width right above or below. */
  const stacked = (m) => m.area >= 0.3 * refDot * Math.min(1, m.hl / hChar) ** 2
    && near(m.cx, m.cy, Math.max(2, 0.12 * hChar), 0.9 * hChar).some((o) => o !== m && Math.abs(o.cy - m.cy) > 0.15 * hChar && o.w <= 1.6 * m.w + 1 && m.w <= 1.6 * o.w + 1);

  /**
   * " and ditto marks: a second mark of about the same size close beside it, on the
   * same level, in line with a row of text (a ditto stands in a table column, away
   * from the words but level with them).
   */
  const sideBySide = (m) => near(m.cx, m.cy, 0.9 * hChar, 0.3 * hChar).some((o) => o !== m
    && Math.abs(o.cy - m.cy) <= 0.25 * hChar && Math.abs(o.cx - m.cx) >= 0.6 * Math.max(m.w, o.w)
    && o.area >= m.area / 3 && m.area >= o.area / 3 && Math.max(o.w, o.h) <= 2 * Math.max(m.w, m.h))
    && lettersNear(m.cx, m.cy, 0.35 * w, 0.5 * hChar).filter((t) => Math.abs(t.cy - m.cy) <= 0.5 * t.h).length >= 2;

  // Where the writing is, across the page: its middle is where a page number or an ornament stands.
  let textLeft = Infinity;
  let textRight = -Infinity;
  for (const t of letters) {
    textLeft = Math.min(textLeft, x0[t.l]);
    textRight = Math.max(textRight, x1[t.l]);
  }
  const middle = letters.length >= 3 ? (textLeft + textRight) / 2 : w / 2;
  /**
   * A short mark in open paper, three lines or more from any writing: no colon, pulli or
   * comma stands that far from its words. A mark in the middle of the writing's width may be
   * a page number or an ornament, and one as tall as half a letter may be a digit: both stay.
   */
  const strayInSpace = (m) => m.gap > 3 * hChar && m.h < 0.5 * hChar && Math.abs(m.cx - middle) > 1.5 * hChar;

  for (const m of small) {
    if (inPicture(m)) continue; // part of an illustration or stamp
    const size = Math.max(m.w, m.h);
    // Judged against the writing beside it: a comma in small print is not a speck.
    const scale = Math.min(1, m.hl / hChar);
    const tiny = m.area <= 0.22 * refDot * scale * scale && size <= 0.75 * stroke * scale + 1;
    const letterSized = size > 0.4 * hChar || size > 0.55 * hSmall;
    const reach = Math.max(m.hl, 0.8 * hChar); // distances are judged against the larger writing
    const at = Math.round(m.cy) * w + Math.round(m.cx);
    const keep = (reason) => kept.push({ l: m.l, reason, bbox: bbox(m.l) });
    const take = (type) => {
      marks.push({ l: m.l, type, area: m.area, bbox: bbox(m.l) });
      removeLabel[m.l] = 1;
    };
    if (m.gap > reach) {
      if (inDotRow(m)) keep('part of a row of dots');
      else if (strayInSpace(m)) take(solidSpot(m) ? 'blot' : 'isolated-dot');
      else if (stacked(m)) keep('two dots, one above the other: may be a colon');
      else if (aboveLetter(m)) keep('a dot above a letter: may be a pulli');
      else if (inCrumbRow(m) || inBrokenRule(m)) keep('part of a faint row of marks or a broken line');
      else if (!betweenText(m) && solidSpot(m)) {
        if (sideBySide(m)) keep('two marks side by side: may be a quotation or ditto mark');
        else take('blot');
      }
      else if (letterSized) keep('large enough to be a letter, digit or hand-drawn mark');
      else if (wornWriting(m, at) || (!tiny && crowd(m) >= 6)) keep('a cluster that may be faint writing');
      else if (!tiny && (wide[at] || betweenText(m))) keep('on a text line: may be a bullet or punctuation');
      else take('isolated-dot');
    } else if (m.gap > 0.5 * m.hl) {
      if (inDotRow(m)) keep('part of a row of dots');
      else if (stacked(m)) keep('two dots, one above the other: may be a colon');
      else if (aboveLetter(m)) {
        if (!band[at]) keep('a dot above a letter: may be a pulli');
      } else if (inCrumbRow(m) || inBrokenRule(m)) keep('part of a faint row of marks or a broken line');
      else if (wornWriting(m, at)) keep('a cluster that may be faint writing');
      else if (tiny && !lowRes) take(band[at] ? 'fine-speck' : 'between-lines');
      else if (!band[at]) {
        const clear = conservative ? !faded && m.gap > 0.7 * m.hl && size <= 0.35 * m.hl && crowd(m) < 2 : size <= 0.5 * m.hl && crowd(m) < 4;
        if (clear && !letterSized) take('between-lines');
        else keep('close to text: may belong to a letter');
      } // else: on a line, so it is punctuation
    } else if (tiny && !conservative && stroke * scale >= 3.5 && m.gap >= Math.max(3, 0.6 * stroke * scale) && near(m.cx, m.cy, 0.35 * m.hl).length <= 3) {
      // Pulli, vowel signs, diacritics and punctuation live this close to letters: only
      // marks far smaller than the page's own dots, and clear of the stroke, may go.
      take('fine-speck');
    }
  }

  // Stray marks along the page edges: smears, crumbs of the book edge or the scanner lid,
  // and pieces of a broken edge line, in the margin outside the block of writing and with
  // no writing near them. Words in the margin (notes) are writing and stay; so does a mark
  // shaped like a lone letter or digit (a page number), a short row of digit-like marks
  // (a page number in small print), and a line along most of the page. Small marks the
  // dot rules kept only for their size are looked at again here.
  const wordBoxes = [];
  for (let l = 1; l <= count; l += 1) if (inWord[l] && !removeLabel[l]) wordBoxes.push(l);
  {
    const pick = (values, q) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.max(0, Math.round(q * (values.length - 1))))];
    const margin = 0.5 * hChar;
    // A page with hardly any writing (a blank leaf) has no block: its margins are all of it.
    const block = wordBoxes.length >= 3 ? [
      pick(wordBoxes.map((l) => x0[l]), 0.02) - margin, pick(wordBoxes.map((l) => y0[l]), 0.02) - margin,
      pick(wordBoxes.map((l) => x1[l]), 0.98) + margin, pick(wordBoxes.map((l) => y1[l]), 0.98) + margin,
    ] : [w, h, -1, -1];
    const zone = 0.09 * Math.min(w, h);
    const outside = (l) => x1[l] < block[0] || x0[l] > block[2] || y1[l] < block[1] || y0[l] > block[3];
    const edgeCandidate = new Uint8Array(count + 1);
    const candidates = [];
    const touchesEdge = (l) => Math.min(x0[l], y0[l], w - 1 - x1[l], h - 1 - y1[l]) === 0;
    // Page and verse numbers are often set in bold, up to about twice as thick as the
    // text; they stand in the margin of the print, a little in from the edge of the scan,
    // where debris clinging to the very edge does not.
    // On thin-stroked pages a bold digit may be thicker still: up to about a third of its height.
    const strokeLike = (l) => thicknessOf(l) <= (Math.min(x0[l], y0[l], w - 1 - x1[l], h - 1 - y1[l]) >= 0.03 * Math.min(w, h)
      ? Math.max(2.2 * stroke, 0.35 * bh(l)) : 1.6 * stroke);
    const letterShaped = (l) => !touchesEdge(l) && bh(l) >= 0.6 * hChar && bh(l) <= 1.6 * hChar && bw(l) <= 0.8 * bh(l)
      && area[l] < 0.6 * bw(l) * bh(l) && strokeLike(l);
    const ditto = new Set(kept.filter((k) => k.reason.startsWith('two marks side by side')).map((k) => k.l));
    const crumbs = []; // marks the word finder joined into a "word"
    const further = []; // crumbs a little further in, still outside the writing
    for (let l = 1; l <= count; l += 1) {
      if (!(isText[l] || isSmall[l]) || removeLabel[l] || ditto.has(l)) continue;
      if (bw(l) > 0.5 * w || bh(l) > 0.5 * h) continue; // a frame or a ruled line along the page
      const fromEdge = Math.min(x0[l], y0[l], w - 1 - x1[l], h - 1 - y1[l]);
      if (fromEdge > 2 * zone) continue;
      if (!outside(l)) continue;
      if (pictures.includes(l)) continue;
      if (fromEdge > zone) {
        if (!inWord[l] && !letterShaped(l)) further.push(l);
        continue;
      }
      if (inWord[l]) {
        crumbs.push(l);
        continue;
      }
      edgeCandidate[l] = 1;
      candidates.push(l);
    }
    // A "word" in the margin no taller than one large letter and no wider than three,
    // with no part shaped like a letter, is a cluster of crumbs; a real note keeps its letters.
    const group = crumbs.map((_, k) => k);
    const root = (k) => (group[k] === k ? k : (group[k] = root(group[k])));
    const gapOf = (a, b) => Math.max(0, x0[b] - x1[a], x0[a] - x1[b], y0[b] - y1[a], y0[a] - y1[b]);
    for (let a = 0; a < crumbs.length; a += 1) {
      for (let b = a + 1; b < crumbs.length; b += 1) if (gapOf(crumbs[a], crumbs[b]) <= 0.6 * hChar) group[root(a)] = root(b);
    }
    const clusters = new Map();
    for (let k = 0; k < crumbs.length; k += 1) {
      const g = root(k);
      if (!clusters.has(g)) clusters.set(g, []);
      clusters.get(g).push(crumbs[k]);
    }
    const crumbCluster = new Uint8Array(count + 1);
    for (const parts of clusters.values()) {
      const left = Math.min(...parts.map((l) => x0[l]));
      const right = Math.max(...parts.map((l) => x1[l]));
      const top = Math.min(...parts.map((l) => y0[l]));
      const bottom = Math.max(...parts.map((l) => y1[l]));
      if (right - left + 1 > 3 * hChar || bottom - top + 1 > 1.6 * hChar) continue;
      if (parts.some(letterShaped)) continue;
      for (const l of parts) {
        edgeCandidate[l] = 1;
        crumbCluster[l] = 1;
        candidates.push(l);
      }
    }
    const reachOut = 1.5 * hChar;
    const boxGap = (a, b) => Math.hypot(Math.max(0, x0[b] - x1[a], x0[a] - x1[b]), Math.max(0, y0[b] - y1[a], y0[a] - y1[b]));
    // A crumb a little further in that lies beside a candidate is part of the same debris;
    // so is a dot-sized one beside debris the dot rules already took out of the margin
    // (letters and lines need a candidate beside them, not just a removed speck).
    const fromEdgeOf = (l) => Math.min(x0[l], y0[l], w - 1 - x1[l], h - 1 - y1[l]);
    for (let grew = true; grew;) {
      grew = false;
      for (let k = further.length - 1; k >= 0; k -= 1) {
        const l = further[k];
        if (!candidates.some((c) => boxGap(c, l) <= reachOut)) continue;
        edgeCandidate[l] = 1;
        candidates.push(l);
        further.splice(k, 1);
        grew = true;
      }
    }
    // Only after that, and drawing nothing else in: a dot-sized crumb beside debris that the
    // dot rules already took from the edge zone itself.
    const debris = marks.filter((m) => removeLabel[m.l] && outside(m.l) && fromEdgeOf(m.l) <= zone).map((m) => m.l);
    for (const l of further) {
      if (!isSmall[l] || !debris.some((c) => boxGap(c, l) <= reachOut)) continue;
      edgeCandidate[l] = 1;
      candidates.push(l);
    }
    /** Digits of a number: another mark of about the same height level with it, close beside. */
    const digitLike = (l) => !touchesEdge(l) && bh(l) >= 0.35 * hChar && bw(l) <= 1.2 * bh(l);
    const inNumber = (l) => digitLike(l) && candidates.some((o) => o !== l && digitLike(o)
      && bh(o) <= 1.5 * bh(l) && bh(l) <= 1.5 * bh(o) && Math.abs((y0[o] + y1[o]) - (y0[l] + y1[l])) / 2 <= 0.25 * Math.max(bh(l), bh(o))
      && Math.max(x0[o], x0[l]) - Math.min(x1[o], x1[l]) <= 0.6 * hChar);
    const others = [];
    for (let l = 1; l <= count; l += 1) if (isText[l] && !edgeCandidate[l] && !removeLabel[l]) others.push(l);
    /** A letter of a short word in the margin (a running head, a printer's signature): another letter right beside it on its row. */
    const letterLike = (l) => !crumbCluster[l] && !touchesEdge(l) && bh(l) >= 0.5 * hChar && bh(l) <= 1.6 * hChar && strokeLike(l);
    const inMarginWord = (l) => letterLike(l) && candidates.some((o) => o !== l && letterLike(o)
      && Math.min(y1[o], y1[l]) - Math.max(y0[o], y0[l]) + 1 >= 0.5 * Math.min(bh(o), bh(l))
      && Math.max(x0[o], x0[l]) - Math.min(x1[o], x1[l]) <= 0.6 * hChar);
    // First what stays: it then owns the marks right beside it, a letter space away (the dash of "4-1").
    const judged = new Uint8Array(count + 1);
    const stays = [];
    for (const l of candidates) {
      let reason = null;
      if (letterShaped(l)) reason = 'shaped like a letter or digit in the margin: may be a page number';
      else if (!crumbCluster[l] && inNumber(l)) reason = 'level with a mark beside it in the margin: may be a page number';
      else if (inMarginWord(l)) reason = 'beside another letter in the margin: may be part of a heading or a printed mark';
      if (!reason) continue;
      judged[l] = 1;
      if (!isSmall[l]) kept.push({ l, reason, bbox: bbox(l) });
      stays.push(l);
    }
    // Judged against the size of the writing beside it: a large title must not make the
    // small print near a smear look close enough to own it. A mark that stays for being
    // beside writing is writing in turn for the marks beside it (the letters of a heading).
    const open = candidates.filter((l) => !judged[l]);
    for (let grew = true; grew;) {
      grew = false;
      for (let k = open.length - 1; k >= 0; k -= 1) {
        const l = open[k];
        if (!others.some((o) => boxGap(o, l) <= 1.5 * Math.min(hChar, Math.max(local[o], bh(o))))
          && !stays.some((o) => boxGap(o, l) <= 0.6 * hChar)) continue;
        open.splice(k, 1);
        others.push(l);
        grew = true;
      }
    }
    for (const l of open) {
      marks.push({ l, type: 'edge-mark', area: area[l], bbox: bbox(l) });
      removeLabel[l] = 1;
    }
    for (let k = kept.length - 1; k >= 0; k -= 1) if (removeLabel[kept[k].l]) kept.splice(k, 1);
  }

  // A crumb right beside a small mark that stays belongs to it (a comma or a dot
  // broken in two by the scan), so it stays as well.
  const join = Math.max(2, 0.15 * hChar);
  const beside = (a, b) => Math.max(x0[a.l], x0[b.l]) - Math.min(x1[a.l], x1[b.l]) - 1 <= join && Math.max(y0[a.l], y0[b.l]) - Math.min(y1[a.l], y1[b.l]) - 1 <= join;
  for (let changed = true; changed;) {
    changed = false;
    for (let k = marks.length - 1; k >= 0; k -= 1) {
      const m = byLabel[marks[k].l];
      if (!m) continue; // a scratch
      const partOf = near(m.cx, m.cy, hChar).some((o) => o !== m && !removeLabel[o.l] && o.area >= 0.25 * refDot && beside(m, o));
      if (!partOf) continue;
      removeLabel[m.l] = 0;
      kept.push({ l: m.l, reason: 'part of a small mark beside it', bbox: bbox(m.l) });
      marks.splice(k, 1);
      changed = true;
    }
  }

  const spots = !flags.illustrations && inkDepth > 60 ? findWhiteSpots({ img, bg, w, h, inkDepth, stroke }) : [];
  const background = !flags.illustrations && (paper.grain >= 3 || paper.unevenness >= 6 || paper.level < 235);
  const faint = background ? faintStructure({ img, bg, dist, w, h, hChar, step }) : null;

  return {
    ...base, comps, hChar, stroke, inkDepth, refDot, textMask, dist, removeLabel, marks, kept, spots, background, faint,
    mode: { conservative, lowRes, faded, dense }, smallCount: small.length,
  };
}
