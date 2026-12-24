import sharp from 'sharp';
import { labelComponents } from '../../server/imaging/edges/morphology.js';
import { KURAL, PUNCTUATION_LINE, gaussian, rng } from './manuscripts.js';

/**
 * Synthetic pages with *known* text and *known* stamps (Phase 5). Text and stamp
 * are drawn on separate layers, so the tests can state exactly how much stamp ink
 * is left and how many letters, pulli and punctuation marks survive.
 */
const PURPLE = [118, 74, 168];
const BLACK = [32, 30, 34];
const FONT = 'Nirmala UI';
const PUNCTUATION = 'க். ப், ம்; ன்: ல்! ள்? ய் ர் ழ் ஃ “அது.” – (இது), ‘எது?’';

/** Positions are fractions of the page; sizes fractions of its width. */
export const STAMP_PAGES = {
  'round-purple': { stamps: [{ kind: 'round', x: 0.74, y: 0.8, r: 0.12, tilt: 9, ink: PURPLE }], expect: 'removed' },
  'round-black': { stamps: [{ kind: 'round', x: 0.74, y: 0.78, r: 0.12, tilt: 10, ink: BLACK }], expect: 'removed' },
  'oval-black': { stamps: [{ kind: 'round', x: 0.7, y: 0.78, r: 0.13, flat: 0.72, tilt: -8, ink: BLACK }], expect: 'removed' },
  rectangular: { stamps: [{ kind: 'box', x: 0.3, y: 0.8, w: 0.34, h: 0.11, tilt: 6, ink: PURPLE }], expect: 'removed' },
  'date-box': { stamps: [{ kind: 'box', x: 0.7, y: 0.82, w: 0.24, h: 0.13, tilt: -7, ink: [40, 80, 170], lines: ['CICT LIBRARY', '24 JUL 2023', 'CHENNAI'] }], expect: 'removed' },
  faded: { stamps: [{ kind: 'round', x: 0.7, y: 0.8, r: 0.12, tilt: 8, ink: PURPLE, strength: 0.4 }], expect: 'removed' },
  dark: { stamps: [{ kind: 'round', x: 0.7, y: 0.8, r: 0.12, tilt: 8, ink: [70, 20, 110], bold: 1.8 }], expect: 'removed' },
  multiple: { stamps: [{ kind: 'round', x: 0.76, y: 0.82, r: 0.11, tilt: 12, ink: PURPLE }, { kind: 'box', x: 0.27, y: 0.8, w: 0.32, h: 0.1, tilt: -5, ink: PURPLE }], expect: 'removed' },
  'near-edge': { stamps: [{ kind: 'round', x: 0.93, y: 0.8, r: 0.12, tilt: 9, ink: PURPLE }], expect: 'removed' },
  'over-text': { stamps: [{ kind: 'round', x: 0.45, y: 0.32, r: 0.14, tilt: 9, ink: PURPLE }], expect: 'removed' },
  'over-punctuation': { lines: [PUNCTUATION, PUNCTUATION, ...KURAL.slice(0, 2), PUNCTUATION], stamps: [{ kind: 'round', x: 0.4, y: 0.16, r: 0.13, tilt: -9, ink: PURPLE }], expect: 'removed' },
  'over-page-number': { pageNumber: true, stamps: [{ kind: 'round', x: 0.5, y: 0.92, r: 0.1, tilt: 9, ink: PURPLE }], expect: 'removed' },
  'black-over-page-number': { pageNumber: true, stamps: [{ kind: 'round', x: 0.5, y: 0.91, r: 0.1, tilt: 9, ink: BLACK }], expect: 'untouched' },
  'black-over-text': { stamps: [{ kind: 'round', x: 0.45, y: 0.32, r: 0.14, tilt: 9, ink: BLACK }], expect: 'untouched' },
  'colour-logo': { stamps: [{ kind: 'round', x: 0.72, y: 0.78, r: 0.11, tilt: 0, ink: [30, 90, 160] }], expect: 'untouched' },
  emblem: { emblem: true, stamps: [], expect: 'untouched' },
  'round-symbols': { symbols: true, stamps: [], expect: 'untouched' },
  'printed-box': { box: true, stamps: [], expect: 'untouched' },
  'no-stamp': { stamps: [], expect: 'untouched' },
};

const W = 1749;
const H = 2481;
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const svgAlpha = async (body) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${body}</svg>`;
  const { data } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return Uint8Array.from({ length: W * H }, (_, i) => data[i * 4 + 3]);
};

function stampSvg(s) {
  const cx = s.x * W;
  const cy = s.y * H;
  const bold = s.bold ?? 1;
  const letters = (text, r, from, step, size) => [...text].map((ch, i) => {
    const a = from + i * step;
    return `<text x="0" y="${-r}" font-size="${size}" font-weight="600" font-family="Arial" text-anchor="middle" transform="rotate(${a})">${esc(ch)}</text>`;
  }).join('');
  if (s.kind === 'round') {
    const r = s.r * W;
    const title = 'CLASSICAL TAMIL LIBRARY * CHENNAI *';
    return `<g transform="translate(${cx} ${cy}) scale(1 ${s.flat ?? 1}) rotate(${s.tilt})" fill="#000">
      <circle r="${r}" fill="none" stroke="#000" stroke-width="${6 * bold}"/><circle r="${r * 0.68}" fill="none" stroke="#000" stroke-width="${4 * bold}"/>
      ${letters(title, r * 0.77, 0, 360 / title.length, r * 0.16)}
      <g font-family="Arial" font-weight="600" text-anchor="middle" font-size="${r * 0.17}"><text y="${-r * 0.25}">CICT LIBRARY</text><text y="${r * 0.03}">ACCN NO</text><text y="${r * 0.32}">CT 84813</text></g></g>`;
  }
  const w = s.w * W;
  const h = s.h * W;
  const lines = s.lines ?? ['CICT LIBRARY', 'COMPLIMENTARY COPY'];
  const size = Math.min(h / (lines.length * 1.5), w / 12);
  return `<g transform="translate(${cx} ${cy}) rotate(${s.tilt})"><rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-width="${6 * bold}"/>
    <g font-family="Arial" font-weight="600" text-anchor="middle" font-size="${size}">${lines.map((t, i) => `<text y="${(i - (lines.length - 1) / 2) * size * 1.4 + size * 0.35}">${esc(t)}</text>`).join('')}</g></g>`;
}

const EMBLEM = `<g transform="translate(${W / 2} ${H * 0.72})"><circle r="170" fill="none" stroke="#000" stroke-width="6"/><circle r="118" fill="none" stroke="#000" stroke-width="4"/>
  ${[...'THE MADURA TAMIL SANGAM * MADURAI * '].map((c, i, all) => `<text y="-132" font-size="26" font-family="Arial" font-weight="600" text-anchor="middle" transform="rotate(${(i * 360) / all.length})">${c}</text>`).join('')}
  <path d="M-60 90 L-75 20 L-40 -30 L-30 -80 L0 -105 L30 -80 L40 -30 L75 20 L60 90 Z"/><circle cy="-50" r="14" fill="#fff"/></g>`;
const SYMBOLS = `<g fill="none" stroke="#000" stroke-width="5">
  ${[0.2, 0.4, 0.6, 0.8].map((x, i) => `<circle cx="${x * W}" cy="${H * 0.72}" r="${26 + 14 * i}"/>`).join('')}
  <circle cx="${W * 0.35}" cy="${H * 0.86}" r="120"/><path d="M${W * 0.35 - 120} ${H * 0.86}h240M${W * 0.35} ${H * 0.86 - 120}v240"/><circle cx="${W * 0.7}" cy="${H * 0.86}" r="70"/><circle cx="${W * 0.7}" cy="${H * 0.86}" r="8" fill="#000"/></g>`;
const BOX = `<rect x="${W * 0.2}" y="${H * 0.7}" width="${W * 0.6}" height="${H * 0.12}" fill="none" stroke="#000" stroke-width="7"/>
  <text x="${W / 2}" y="${H * 0.75}" font-family="${FONT}" font-size="54" text-anchor="middle">காணிக்கை</text><text x="${W / 2}" y="${H * 0.79}" font-family="${FONT}" font-size="48" text-anchor="middle">தமிழ் அன்னைக்கு</text>`;

/** @returns {Promise<{ png, rgb, width, height, text: Uint8Array, stamp: Uint8Array, stamps }>} */
export async function buildStampPage(kind, { seed = 5 } = {}) {
  const spec = STAMP_PAGES[kind];
  const alpha = new Uint8Array(W * H);
  const lay = (data, w, h, x0, y0) => {
    for (let y = 0; y < h && y + y0 < H; y += 1) {
      for (let x = 0; x < w && x + x0 < W; x += 1) {
        const i = (y + y0) * W + x + x0;
        const a = data[(y * w + x) * 4 + 3];
        if (a > alpha[i]) alpha[i] = a;
      }
    }
  };
  const write = async (text, pt, x, y, width) => {
    const { data, info } = await sharp({ text: { text: esc(text), font: `${FONT} ${pt}`, dpi: 300, width, spacing: 20, rgba: true } }).raw().toBuffer({ resolveWithObject: true });
    lay(data, info.width, info.height, x, y);
  };
  await write((spec.lines ?? [...KURAL.slice(0, 5), PUNCTUATION_LINE]).join('\n\n'), 12, 200, 190, W - 400);
  if (spec.pageNumber) await write('128', 12, W / 2 - 40, Math.round(H * 0.91), 200);
  const drawing = [spec.emblem && EMBLEM, spec.symbols && SYMBOLS, spec.box && BOX].filter(Boolean).join('');
  if (drawing) {
    const d = await svgAlpha(drawing);
    for (let i = 0; i < d.length; i += 1) if (d[i] > alpha[i]) alpha[i] = d[i];
  }
  const rand = rng(seed);
  const rgb = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) {
    const grain = 1.5 * gaussian(rand);
    for (let k = 0; k < 3; k += 1) rgb[i * 3 + k] = ([249, 247, 240][k] + grain) * (1 - (alpha[i] / 255) * 0.88);
  }
  const stamp = new Uint8Array(W * H);
  for (const s of spec.stamps) {
    const a = await svgAlpha(stampSvg(s));
    // A rubber stamp prints unevenly.
    const uneven = await sharp(Buffer.from(Uint8Array.from({ length: 60 * 85 }, () => 150 + 105 * rand())), { raw: { width: 60, height: 85, channels: 1 } })
      .resize(W, H, { fit: 'fill', kernel: 'cubic' }).toColourspace('b-w').raw().toBuffer();
    for (let i = 0; i < a.length; i += 1) {
      if (!a[i]) continue;
      const t = (a[i] / 255) * (uneven[i] / 255) * (s.strength ?? 1);
      if (a[i] >= 128) stamp[i] = 1;
      for (let k = 0; k < 3; k += 1) rgb[i * 3 + k] *= 1 - t * (1 - s.ink[k] / 255);
    }
  }
  const bytes = Uint8Array.from(rgb, (v) => Math.max(0, Math.min(255, Math.round(v))));
  const text = Uint8Array.from(alpha, (a) => (a >= 128 ? 1 : 0));
  const png = await sharp(bytes, { raw: { width: W, height: H, channels: 3 } }).withMetadata({ density: 300 }).png().toBuffer();
  return { kind, spec, png, rgb: bytes, width: W, height: H, text, stamp, stamps: spec.stamps };
}

/**
 * Compare the page before and after stamp removal with the known layers.
 * @returns {{ marks, marksKept, small, smallKept, textKept, stampLeft }}
 */
export function scoreStamp(page, before, after) {
  const { text, stamp, width: w, height: h } = page;
  const c = labelComponents(text, w, h);
  const was = new Uint32Array(c.count + 1);
  const is = new Uint32Array(c.count + 1);
  const nearText = new Uint8Array(w * h);
  for (let y = 3; y < h - 3; y += 1) for (let x = 3; x < w - 3; x += 1) if (text[y * w + x]) for (let yy = y - 3; yy <= y + 3; yy += 1) for (let xx = x - 3; xx <= x + 3; xx += 1) nearText[yy * w + xx] = 1;
  let inkBefore = 0;
  let inkAfter = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i]) {
      if (before[i] < 140) was[c.labels[i]] += 1;
      if (after[i] < 140) is[c.labels[i]] += 1;
    } else if (stamp[i] && !nearText[i]) {
      if (before[i] < 215) inkBefore += 1;
      if (after[i] < 215) inkAfter += 1;
    }
  }
  const s = { marks: 0, marksKept: 0, small: 0, smallKept: 0, textKept: 1, stampLeft: inkBefore ? inkAfter / inkBefore : 0 };
  let all = 0;
  let kept = 0;
  for (let l = 1; l <= c.count; l += 1) {
    if (was[l] < 6) continue;
    const ok = is[l] >= 0.9 * was[l];
    const small = c.area[l] < 260; // pulli, dots, commas
    s.marks += 1;
    s.marksKept += ok;
    s.small += small;
    s.smallKept += small && ok;
    all += was[l];
    kept += Math.min(is[l], was[l]);
  }
  if (all) s.textKept = kept / all;
  return s;
}
