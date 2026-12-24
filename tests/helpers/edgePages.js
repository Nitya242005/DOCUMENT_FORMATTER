import sharp from 'sharp';
import { KURAL, rng, gaussian } from './manuscripts.js';

/**
 * Synthetic scanned pages with edge artefacts and exact ground truth
 * (Phase 3). Every page carries genuine content right next to all four
 * edges, so the tests can prove that cleaning removes the artefacts and
 * keeps the content:
 *   - a running header near the top edge,
 *   - a page number in the bottom-right corner,
 *   - a marginal note near the left edge, a word ending near the right edge,
 *   - words full of pulli dots and a full stop near the bottom-left corner.
 *
 * Returns masks for the text, for the artefacts, and for the shading.
 */

const W = 1749; // A5 at 300 dpi
const H = 2481;
const DPI = 300;

const SNIPPETS = {
  header: 'அதிகாரம் ௧ — கடவுள் வாழ்த்து',
  pageNumber: '௧௨',
  leftNote: 'குறிப்பு: அகர',
  rightWord: 'உலகு.',
  pulli: 'கண்ணீர்க் கற்க.',
};

export const EDGE_CASES = {
  clean: { expect: [] },
  'thick-border': { border: { top: [70, 115], bottom: [60, 100], left: [85, 125], right: [65, 105] }, level: 22, expect: ['dark-border'] },
  'thin-border': { lines: { top: 5, bottom: 7, left: 4, right: 6 }, level: 25, expect: ['border-line'] },
  'dark-top-bottom': { border: { top: [95, 150], bottom: [80, 140] }, level: 38, expect: ['dark-border'] },
  'dark-left-right': { border: { left: [70, 130], right: [60, 120] }, level: 30, expect: ['dark-border'] },
  corners: { corners: ['top-left', 'top-right', 'bottom-left'], level: 25, expect: ['corner'] },
  dots: { dots: 28, level: 20, expect: ['dots'] },
  binding: { binding: { side: 'left', depth: 0.13, min: 0.38 }, textLeft: 0.035, expect: ['binding-shadow'] },
  'edge-shadow': { shadow: { top: 0.07, right: 0.08 }, expect: ['edge-shadow'] },
  'scanner-background': { scanner: { level: 108, inset: { top: 110, bottom: 95, left: 120, right: 100 }, angle: 1.2 }, expect: ['scanner-background'] },
  combined: { border: { left: [55, 85] }, binding: { side: 'left', depth: 0.1, min: 0.45 }, corners: ['top-right'], dots: 12, level: 24, expect: ['dark-border', 'binding-shadow', 'corner', 'dots'] },
};

async function textAlpha(text, pt, maxWidth) {
  const { data, info } = await sharp({
    text: { text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;'), font: `Nirmala UI ${pt}`, dpi: DPI, width: maxWidth, rgba: true },
  }).raw().toBuffer({ resolveWithObject: true });
  const a = new Uint8Array(info.width * info.height);
  for (let i = 0; i < a.length; i += 1) a[i] = data[i * 4 + 3];
  return { a, w: info.width, h: info.height };
}

function paste(dst, src, x0, y0) {
  for (let y = 0; y < src.h; y += 1) {
    const yy = y + y0;
    if (yy < 0 || yy >= H) continue;
    for (let x = 0; x < src.w; x += 1) {
      const xx = x + x0;
      if (xx < 0 || xx >= W) continue;
      const v = src.a[y * src.w + x];
      if (v > dst[yy * W + xx]) dst[yy * W + xx] = v;
    }
  }
  return [x0, y0, x0 + src.w - 1, y0 + src.h - 1];
}

/** Smooth random profile between lo and hi along `len` samples. */
function profile(len, lo, hi, rand) {
  const knots = 9;
  const k = Array.from({ length: knots }, () => lo + rand() * (hi - lo));
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const t = (i / (len - 1)) * (knots - 1);
    const j = Math.min(knots - 2, Math.floor(t));
    const f = t - j;
    const s = f * f * (3 - 2 * f);
    out[i] = k[j] * (1 - s) + k[j + 1] * s + Math.sin(i * 0.21) * 2 + (rand() - 0.5) * 3; // ragged edge
  }
  return out;
}

export async function buildEdgePage(kind, { seed = 11, spec = EDGE_CASES[kind] } = {}) {
  if (!spec) throw new Error(`unknown edge case ${kind}`);
  const rand = rng(seed);
  const paper = [242, 240, 234];
  const ink = [24, 22, 20];
  const level = spec.level ?? 25;

  // Where the page content ends on each side (inside borders/background).
  const inset = { top: 0, bottom: 0, left: 0, right: 0 };
  for (const [side, range] of Object.entries(spec.border ?? {})) inset[side] = range[1];
  for (const [side, t] of Object.entries(spec.lines ?? {})) inset[side] = Math.max(inset[side], t + 4);
  if (spec.scanner) Object.assign(inset, spec.scanner.inset);
  const gap = 22;

  // --- Text layer --------------------------------------------------------
  const alpha = new Uint8Array(W * H);
  const regions = {};
  const blockLeft = Math.round((spec.textLeft ?? 0.14) * W);
  const block = await textAlpha(KURAL.slice(0, 6).join('\n\n'), 12, Math.round(W * 0.8));
  paste(alpha, block, blockLeft, Math.round(0.14 * H));
  const header = await textAlpha(SNIPPETS.header, 10, W);
  regions.header = paste(alpha, header, Math.round((W - header.w) / 2), inset.top + gap);
  const pn = await textAlpha(SNIPPETS.pageNumber, 11, W);
  regions.pageNumber = paste(alpha, pn, W - inset.right - gap - pn.w, H - inset.bottom - gap - pn.h);
  const note = await textAlpha(SNIPPETS.leftNote, 10, W);
  regions.leftNote = paste(alpha, note, inset.left + gap, Math.round(0.62 * H));
  const word = await textAlpha(SNIPPETS.rightWord, 11, W);
  regions.rightWord = paste(alpha, word, W - inset.right - gap - word.w, Math.round(0.7 * H));
  const pulli = await textAlpha(SNIPPETS.pulli, 11, W);
  regions.pulli = paste(alpha, pulli, inset.left + gap, H - inset.bottom - gap - pulli.h - (spec.corners ? 300 : 40));

  const textTruth = new Uint8Array(W * H);
  for (let i = 0; i < alpha.length; i += 1) textTruth[i] = alpha[i] >= 128 ? 1 : 0;

  // --- Illumination (binding / edge shadows) --------------------------------
  const illum = new Float32Array(W * H).fill(1);
  if (spec.binding) {
    const { depth, min } = spec.binding;
    for (let y = 0; y < H; y += 1) {
      const wobble = 1 + 0.15 * Math.sin((y / H) * Math.PI * 2);
      for (let x = 0; x < W; x += 1) {
        const t = Math.min(1, x / (depth * W * wobble));
        illum[y * W + x] *= min + (1 - min) * t * t * (3 - 2 * t);
      }
    }
  }
  if (spec.shadow) {
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        let f = 1;
        if (spec.shadow.top) {
          const d = spec.shadow.top * H;
          if (y < d) f *= 1 - 0.42 * (1 - y / d) ** 2;
        }
        if (spec.shadow.right) {
          const d = spec.shadow.right * W;
          if (W - x < d) f *= 1 - 0.38 * (1 - (W - x) / d) ** 2;
        }
        illum[y * W + x] *= f;
      }
    }
  }

  // --- Compose the clean page ---------------------------------------------
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) {
    const a = alpha[i] / 255;
    const g = gaussian(rand) * 2.5;
    for (let c = 0; c < 3; c += 1) rgb[i * 3 + c] = Math.max(0, Math.min(255, Math.round((paper[c] * (1 - a) + ink[c] * a) * illum[i] + g)));
  }

  // --- Artefacts (written over the page) -------------------------------------
  const artefact = new Uint8Array(W * H);
  const dark = (i, cov = 1) => {
    const g = gaussian(rand) * 4;
    for (let c = 0; c < 3; c += 1) rgb[i * 3 + c] = Math.round(rgb[i * 3 + c] * (1 - cov) + Math.max(0, level + g + c) * cov);
    if (cov >= 0.5) artefact[i] = 1;
  };
  for (const [side, [lo, hi]] of Object.entries(spec.border ?? {})) {
    const along = side === 'top' || side === 'bottom' ? W : H;
    const t = profile(along, lo, hi, rand);
    for (let k = 0; k < along; k += 1) {
      for (let d = 0; d < Math.ceil(t[k]) + 1; d += 1) {
        const cov = Math.max(0, Math.min(1, t[k] - d));
        if (cov <= 0) continue;
        const [x, y] = side === 'top' ? [k, d] : side === 'bottom' ? [k, H - 1 - d] : side === 'left' ? [d, k] : [W - 1 - d, k];
        dark(y * W + x, cov);
      }
    }
  }
  for (const [side, thick] of Object.entries(spec.lines ?? {})) {
    const along = side === 'top' || side === 'bottom' ? W : H;
    for (let k = 0; k < along; k += 1) {
      const off = (k / along) * 2.5; // slightly skewed, still touching the edge
      for (let d = 0; d < thick + off; d += 1) {
        const [x, y] = side === 'top' ? [k, d] : side === 'bottom' ? [k, H - 1 - d] : side === 'left' ? [d, k] : [W - 1 - d, k];
        dark(y * W + x, 1);
      }
    }
  }
  for (const corner of spec.corners ?? []) {
    const R = 150 + rand() * 90;
    const lobes = Array.from({ length: 5 }, () => 0.55 + rand() * 0.6);
    for (let dy = 0; dy < R * 1.3; dy += 1) {
      for (let dx = 0; dx < R * 1.3; dx += 1) {
        const th = Math.atan2(dy, dx) / (Math.PI / 2); // 0..1
        const j = Math.min(3, Math.floor(th * 4));
        const f = th * 4 - j;
        const rr = R * (lobes[j] * (1 - f) + lobes[j + 1] * f);
        const dist = Math.hypot(dx, dy);
        if (dist > rr) continue;
        const x = corner.endsWith('left') ? dx : W - 1 - dx;
        const y = corner.startsWith('top') ? dy : H - 1 - dy;
        dark(y * W + x, Math.min(1, rr - dist));
      }
    }
  }
  const dotBoxes = [];
  if (spec.dots) {
    // Isolated dots: far from every text pixel and from each other.
    const far = (x, y, d) => {
      for (let yy = Math.max(0, y - d); yy <= Math.min(H - 1, y + d); yy += 4) {
        for (let xx = Math.max(0, x - d); xx <= Math.min(W - 1, x + d); xx += 4) if (textTruth[yy * W + xx]) return false;
      }
      return true;
    };
    let tries = 0;
    while (dotBoxes.length < spec.dots && tries < 5000) {
      tries += 1;
      const x = Math.round(30 + rand() * (W - 60));
      const y = Math.round(30 + rand() * (H - 60));
      const rad = 1.5 + rand() * 4.5;
      if (x < inset.left + 30 || x > W - inset.right - 30 || y < inset.top + 30 || y > H - inset.bottom - 30) continue;
      if (!far(x, y, 110) || dotBoxes.some((b) => Math.hypot(b[0] - x, b[1] - y) < 120)) continue;
      for (let yy = Math.floor(y - rad - 1); yy <= y + rad + 1; yy += 1) {
        for (let xx = Math.floor(x - rad - 1); xx <= x + rad + 1; xx += 1) {
          const cov = Math.max(0, Math.min(1, rad + 0.5 - Math.hypot(xx - x, yy - y)));
          if (cov > 0) dark(yy * W + xx, cov);
        }
      }
      dotBoxes.push([x, y, rad]);
    }
  }

  let out = rgb;
  let textMask = textTruth;
  let artefactMask = artefact;
  if (spec.scanner) {
    // The page lies slightly rotated on a grey scanner bed.
    const { level: bed, angle } = spec.scanner;
    const pw = W - inset.left - inset.right + 2 * 40;
    const ph = H - inset.top - inset.bottom + 2 * 40;
    const cx = inset.left - 40 + pw / 2;
    const cy = inset.top - 40 + ph / 2;
    const cos = Math.cos((angle * Math.PI) / 180);
    const sin = Math.sin((angle * Math.PI) / 180);
    out = new Uint8Array(W * H * 3);
    textMask = new Uint8Array(W * H);
    artefactMask = new Uint8Array(W * H);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        // Source pixel in page coordinates (rotate about the page centre).
        const u = cos * (x - cx) + sin * (y - cy) + cx;
        const v = -sin * (x - cx) + cos * (y - cy) + cy;
        const i = y * W + x;
        const inside = u >= cx - pw / 2 && u < cx + pw / 2 && v >= cy - ph / 2 && v < cy + ph / 2;
        if (!inside) {
          const g = gaussian(rand) * 3;
          for (let c = 0; c < 3; c += 1) out[i * 3 + c] = Math.round(bed + g + (c === 2 ? 4 : 0));
          artefactMask[i] = 1;
          continue;
        }
        const su = Math.min(W - 1, Math.max(0, Math.round(u)));
        const sv = Math.min(H - 1, Math.max(0, Math.round(v)));
        const s = sv * W + su;
        out.set(rgb.subarray(s * 3, s * 3 + 3), i * 3);
        textMask[i] = textTruth[s];
      }
    }
  }

  const shadeMask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i += 1) if (illum[i] < 0.97 && !artefactMask[i]) shadeMask[i] = 1;
  const png = await sharp(out, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  return { kind, png, rgb: out, width: W, height: H, textTruth: textMask, artefactTruth: artefactMask, shadeTruth: shadeMask, regions, dots: dotBoxes, expect: spec.expect, paper, ink };
}

/**
 * Score a cleaned page against the truth:
 *   textKept      share of true text pixels that are still dark
 *   artefactLeft  share of artefact pixels (away from text) still darker than paper
 *   shadeLeft     mean remaining darkening of shaded paper (grey levels)
 *   regionsKept   per near-edge region: share of its text pixels still dark
 */
export function scoreCleaning(page, lumaOut) {
  const { width: w, height: h, textTruth, artefactTruth, shadeTruth } = page;
  const paperL = (page.paper[0] * 299 + page.paper[1] * 587 + page.paper[2] * 114) / 1000;
  const darkLimit = (paperL + 24) / 2;
  let text = 0;
  let kept = 0;
  let art = 0;
  let artLeft = 0;
  let shade = 0;
  let shadeSum = 0;
  // Pixels next to text are excluded from the artefact count (soft text edges).
  const nearText = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!textTruth[y * w + x]) continue;
      for (let dy = -3; dy <= 3; dy += 1) {
        for (let dx = -3; dx <= 3; dx += 1) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < h && xx >= 0 && xx < w) nearText[yy * w + xx] = 1;
        }
      }
    }
  }
  for (let i = 0; i < w * h; i += 1) {
    if (textTruth[i]) {
      text += 1;
      if (lumaOut[i] < darkLimit) kept += 1;
    } else if (artefactTruth[i] && !nearText[i]) {
      art += 1;
      if (lumaOut[i] < paperL - 40) artLeft += 1;
    } else if (shadeTruth[i] && !nearText[i]) {
      shade += 1;
      shadeSum += Math.max(0, paperL - lumaOut[i]);
    }
  }
  const regionsKept = {};
  for (const [name, [x0, y0, x1, y1]] of Object.entries(page.regions)) {
    let t = 0;
    let k = 0;
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y += 1) {
      for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x += 1) {
        const i = y * w + x;
        if (!textTruth[i]) continue;
        t += 1;
        if (lumaOut[i] < darkLimit) k += 1;
      }
    }
    regionsKept[name] = t ? k / t : 1;
  }
  return {
    textKept: text ? kept / text : 1,
    artefactLeft: art ? artLeft / art : 0,
    shadeLeft: shade ? shadeSum / shade : 0,
    regionsKept,
  };
}
