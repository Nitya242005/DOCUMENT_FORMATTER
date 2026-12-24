import sharp from 'sharp';
import { labelComponents } from '../../server/imaging/edges/morphology.js';
import { KURAL, PUNCTUATION_LINE, gaussian, rng } from './manuscripts.js';

/**
 * Synthetic pages with *known* text and *known* noise (Phase 4).
 *
 * Because every text pixel and every noise mark is recorded while the page is
 * built, the tests can state exactly how many pulli, punctuation marks and
 * noise marks survive, without relying on the detector or on OCR.
 */
const WIDE = 'Nirmala UI';
const PUNCTUATION = ['க். ப், ம்; ன்: ல்! ள்? ய் ர் ழ் ஃ', '“அது.” – (இது), ‘எது?’ … 1. 2, 3; 4:', 'Kuṟiñcippāṭṭu, Tolkāppiyam: ḷ, ṇ, ṉ, ī, ā.'];

export const NOISE_PAGES = {
  'isolated-dots': { noise: { dots: 60 } },
  grain: { paper: 222, sigma: 7, noise: { patches: 5 } },
  'white-spots': { noise: { block: true, whiteSpots: 40 } },
  scratches: { lines: KURAL.slice(0, 4), noise: { scratches: 5 } },
  'between-lines': { noise: { between: 30 } },
  'touching-text': { noise: { touching: 60, near: 40 } },
  'thin-strokes': { font: `${WIDE} Semilight`, ink: 90, noise: { dots: 40 } },
  punctuation: { lines: [...PUNCTUATION, ...KURAL.slice(0, 3), ...PUNCTUATION], noise: { dots: 40 } },
  dense: { pt: 7, lines: [...KURAL, ...KURAL.slice(0, 4), PUNCTUATION_LINE], noise: { dots: 40 } },
  faded: { ink: 190, paper: 244, sigma: 3, noise: { dots: 25 } },
  'low-res': { dpi: 100, noise: { dots: 25 } },
  'mixed-sizes': { title: 'தொல்காப்பியம்', small: 'பதிப்பு: சென்னை, 1981. விலை ரூ. 7.50', leaders: true, noise: { dots: 40 } },
  clean: { sigma: 0, paper: 255, ink: 10, noise: {} },
};

async function textBlock(text, font, pt, dpi, width) {
  const markup = text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const { data, info } = await sharp({ text: { text: markup, font: `${font} ${pt}`, dpi, width, spacing: Math.round((pt * dpi / 72) * 0.35), rgba: true } })
    .raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

/** @returns {Promise<{ png: Buffer, width, height, text: Uint8Array, marks: Array<{type, x, y, r, pixels}> }>} */
export async function buildNoisePage(kind, { seed = 11, spec: extra = {} } = {}) {
  const spec = { dpi: 300, pt: 13, font: WIDE, paper: 248, ink: 25, sigma: 1.5, lines: [...KURAL.slice(0, 6), PUNCTUATION_LINE], ...NOISE_PAGES[kind], ...extra };
  const { dpi } = spec;
  const width = Math.round(5.83 * dpi);
  const height = Math.round(8.27 * dpi);
  const margin = Math.round(0.6 * dpi);
  const u = dpi / 300;
  const alpha = new Uint8Array(width * height);
  const place = (block, x0, y0) => {
    for (let y = 0; y < block.h && y + y0 < height; y += 1) {
      for (let x = 0; x < block.w && x + x0 < width; x += 1) {
        const a = block.data[(y * block.w + x) * 4 + 3];
        const i = (y + y0) * width + x + x0;
        if (a > alpha[i]) alpha[i] = a;
      }
    }
  };
  const inner = width - 2 * margin;
  let top = margin;
  if (spec.title) {
    const t = await textBlock(spec.title, `${WIDE} Bold`, 34, dpi, inner);
    place(t, margin, top);
    top += t.h + Math.round(60 * u);
    const s = await textBlock(spec.small, WIDE, 7, dpi, inner);
    place(s, margin, top);
    top += s.h + Math.round(60 * u);
  }
  if (spec.leaders) {
    const s = await textBlock('அகவல் . . . . . . . . . . . 12\nவெண்பா ... 27', WIDE, 11, dpi, inner);
    place(s, margin, top);
    top += s.h + Math.round(60 * u);
  }
  place(await textBlock((spec.title ? spec.lines.slice(0, 3) : spec.lines).join('\n\n'), spec.font, spec.pt, dpi, inner), margin, top);

  const n = width * height;
  const text = new Uint8Array(n);
  const rows = new Uint32Array(height);
  for (let i = 0; i < n; i += 1) if (alpha[i] >= 128) { text[i] = 1; rows[Math.floor(i / width)] += 1; }
  const near = await sharp(Buffer.from(text.map((v) => v * 255)), { raw: { width, height, channels: 1 } }).blur(Math.max(1, 14 * u)).toColourspace('b-w').raw().toBuffer();

  const rand = rng(seed);
  const img = new Float32Array(n);
  for (let i = 0; i < n; i += 1) img[i] = spec.paper + ((spec.ink - spec.paper) * alpha[i]) / 255;
  const marks = [];
  const patches = Array.from({ length: spec.noise.patches ?? 0 }, () => ({ x: rand() * width, y: rand() * height, r: (0.12 + 0.15 * rand()) * width, d: 10 + 12 * rand() }));
  for (const p of patches) {
    for (let i = 0; i < n; i += 1) {
      const q = Math.hypot((i % width) - p.x, Math.floor(i / width) - p.y) / p.r;
      if (q < 1) img[i] -= p.d * (1 - q * q);
    }
  }
  const disc = (type, x, y, r, value) => {
    const pixels = [];
    for (let yy = Math.floor(y - r); yy <= y + r; yy += 1) {
      for (let xx = Math.floor(x - r); xx <= x + r; xx += 1) {
        if (xx < 0 || yy < 0 || xx >= width || yy >= height || (xx - x) ** 2 + (yy - y) ** 2 > r * r) continue;
        const i = yy * width + xx;
        if (!text[i]) pixels.push(i);
        img[i] = type === 'white' ? Math.max(img[i], value) : Math.min(img[i], value);
      }
    }
    marks.push({ type, x, y, r, pixels });
  };
  const spot = (accept) => {
    for (let k = 0; k < 4000; k += 1) {
      const x = Math.round(width * (0.05 + 0.9 * rand()));
      const y = Math.round(height * (0.05 + 0.9 * rand()));
      if (accept(x, y, y * width + x)) return [x, y];
    }
    return null;
  };
  const textRows = [];
  rows.forEach((c, y) => { if (c) textRows.push(y); });
  const lastText = textRows[textRows.length - 1];
  const each = (count, fn) => { for (let k = 0; k < (count ?? 0); k += 1) fn(); };

  // Dots clearly away from the writing: below it and in the margins.
  each(spec.noise.dots, () => {
    const p = spot((x, y) => y > lastText + 120 * u || x < margin - 90 * u || x > width - margin + 110 * u);
    if (p) disc('dot', p[0], p[1], (1.2 + 3.3 * rand()) * u, spec.paper * (0.15 + 0.35 * rand()));
  });
  each(spec.noise.between, () => {
    const p = spot((x, y, i) => y > margin && y < lastText && x > margin && x < width - margin && near[i] === 0);
    if (p) disc('between', p[0], p[1], (1.2 + 2.2 * rand()) * u, 40);
  });
  const edgeOfText = () => spot((x, y, i) => !text[i] && alpha[i] < 30 && near[i] > 40);
  each(spec.noise.near, () => {
    const p = edgeOfText();
    if (p) disc('near', p[0], p[1], (0.8 + 1.0 * rand()) * u, 40);
  });
  each(spec.noise.touching, () => {
    const p = spot((x, y, i) => !text[i] && (text[i - 1] || text[i + 1] || text[i - width] || text[i + width]));
    if (p) disc('touching', p[0], p[1], (1.5 + 2 * rand()) * u, 40);
  });
  each(spec.noise.scratches, () => {
    const p = spot((x, y) => y > lastText + 200 * u && y < height - 260 * u && x < width - 500 * u && x > 60 * u);
    if (!p) return;
    const angle = 0.25 + 1.0 * rand();
    const length = (220 + 200 * rand()) * u;
    const pixels = [];
    for (let t = 0; t < length; t += 0.5) {
      const x = Math.round(p[0] + t * Math.cos(angle));
      const y = Math.round(p[1] + t * Math.sin(angle));
      if (x >= width || y >= height) break;
      img[y * width + x] = 120;
      pixels.push(y * width + x);
    }
    marks.push({ type: 'scratch', x: p[0], y: p[1], r: length, pixels });
  });
  if (spec.noise.block) {
    // A solid printed ornament with specks of white in it.
    const bx = margin;
    const by = Math.min(height - Math.round(420 * u), lastText + Math.round(160 * u));
    const bw = Math.round(700 * u);
    const bh = Math.round(260 * u);
    for (let y = by; y < by + bh; y += 1) for (let x = bx; x < bx + bw; x += 1) img[y * width + x] = spec.ink;
    each(spec.noise.whiteSpots, () => disc('white', bx + (0.08 + 0.84 * rand()) * bw, by + (0.12 + 0.76 * rand()) * bh, (1 + 1.4 * rand()) * u, spec.paper));
  }

  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.max(0, Math.min(255, Math.round(img[i] + (spec.sigma ? gaussian(rand) * spec.sigma : 0))));
  const png = await sharp(out, { raw: { width, height, channels: 1 } }).toColourspace('b-w').png().toBuffer();
  return { kind, png, width, height, text, marks, spec };
}

/** Split the true text into letters and small marks (pulli, dots, commas, diacritics). */
export function textMarks(page) {
  const c = labelComponents(page.text, page.width, page.height);
  const heights = [];
  for (let l = 1; l <= c.count; l += 1) for (let k = 0; k < c.area[l]; k += 40) heights.push(c.y1[l] - c.y0[l] + 1);
  heights.sort((a, b) => a - b);
  const letter = heights[heights.length >> 1];
  const list = Array.from({ length: c.count }, () => []);
  for (let i = 0; i < c.labels.length; i += 1) if (c.labels[i]) list[c.labels[i] - 1].push(i);
  return list.map((pixels, k) => ({ pixels, small: Math.max(c.x1[k + 1] - c.x0[k + 1], c.y1[k + 1] - c.y0[k + 1]) + 1 < 0.5 * letter }));
}

/**
 * Compare the page before and after noise removal with the truth.
 * Only text that is visible before is counted, so the figures describe noise
 * removal alone.
 */
export function scoreNoise(page, before, after) {
  const level = (img, pixels) => pixels.reduce((s, i) => s + img[i], 0) / Math.max(1, pixels.length);
  const medianOf = (img) => {
    const hist = new Uint32Array(256);
    for (const v of img) hist[v] += 1;
    let v = 0;
    for (let acc = hist[0]; acc < img.length / 2; acc += hist[v]) v += 1;
    return v;
  };
  const paper = medianOf(before);
  const paperAfter = medianOf(after);
  const inkPixels = [];
  for (let i = 0; i < page.text.length; i += 1) if (page.text[i]) inkPixels.push(i);
  const ink = level(before, inkPixels);
  // Each page is judged at its own half-way level: whitening the paper is not a loss of ink.
  const mid = (ink + paper) / 2;
  const midAfter = (level(after, inkPixels) + paperAfter) / 2;
  let strokes = 0;
  let strokesKept = 0;
  for (const i of inkPixels) if (before[i] < mid) { strokes += 1; if (after[i] < midAfter) strokesKept += 1; }
  const small = textMarks(page).filter((m) => m.small && level(before, m.pixels) < (ink + 2 * paper) / 3);
  const smallKept = small.filter((m) => m.pixels.filter((i) => after[i] < midAfter || paperAfter - after[i] >= paper - before[i] - 8).length >= 0.95 * m.pixels.length).length;
  const visible = (img, m) => (m.type === 'white' ? level(img, m.pixels) > mid : level(img, m.pixels) < (img === after ? paperAfter : paper) - 0.12 * (paper - ink));
  const byType = {};
  for (const m of page.marks) {
    if (!m.pixels.length || !visible(before, m)) continue;
    byType[m.type] ??= { found: 0, left: 0 };
    byType[m.type].found += 1;
    if (visible(after, m)) byType[m.type].left += 1;
  }
  const spread = (img) => {
    let s = 0;
    let q = 0;
    let c = 0;
    for (let i = 0; i < img.length; i += 7) if (!page.text[i] && img[i] > mid + 0.5 * (paper - mid)) { s += img[i]; q += img[i] ** 2; c += 1; }
    return Math.sqrt(Math.max(0, q / c - (s / c) ** 2));
  };
  const inkArea = (img, level50) => inkPixels.reduce((s, i) => s + (img[i] < level50 ? 1 : 0), 0);
  return {
    strokesKept: strokes ? strokesKept / strokes : 1,
    thickness: inkArea(after, midAfter) / Math.max(1, inkArea(before, mid)) - 1,
    smallMarks: small.length,
    smallKept,
    noise: byType,
    grainBefore: spread(before),
    grainAfter: spread(after),
  };
}
