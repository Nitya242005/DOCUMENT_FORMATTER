import { clamp, dilateMask } from '../ops.js';
import { closeGray, boxBlur, labelComponents, integralMask, rectCount, geodesicGrow } from './morphology.js';

/**
 * Edge artefact detection (Phase 3).
 *
 * The page is split into two layers:
 *   B  the local background: a grey closing that removes everything thinner
 *      than the window (text, thin lines, dots) and keeps the paper level and
 *      large dark areas (borders, scanner background, shadows) with their
 *      outlines exactly in place.
 *   D  thin dark structures: pixels clearly darker than their own background
 *      (text strokes, pulli, punctuation, thin border lines, dots).
 * Text glued to a black border stays in D, because the background under a
 * stroke is the paper next to it, never the border.
 *
 * Decisions are made per region, never by darkness alone:
 *   - large dark regions in B that reach an edge, have a sharp outline and
 *     contain no text            → dark border / scanner background / corner (removed)
 *   - darker regions in B that reach an edge, stay within the edge band and
 *     fade in gradually, or contain the page's text → edge / binding shadow (lifted)
 *   - long thin structures in D running along an edge and touching it
 *                                → thin border line (removed along the line only)
 *   - tiny marks in D with nothing else marked anywhere near them → isolated dots
 *   - anything else, and anything uncertain → kept, and reported.
 *
 * Every changed pixel is owned by one operation, so an operation that fails
 * validation can be undone on its own.
 */

export const EDGE_LIMITS = Object.freeze({
  coreRatio: 0.6,        // background below this × paper = dark (border, scanner bed, deep shadow)
  deepRatio: 0.25,       // background below this × paper cannot be lifted (gain > 4)
  shadowRatio: 0.92,     // background below this × paper = shading worth correcting
  shadowMinRatio: 0.85,  // shading that never gets darker than this is paper tone, left to Phase 2
  shadowMinShare: 0.2,   // and a shadow is that dark over at least this share of its area
  weakRatio: 0.975,      // a corrected shadow is followed outwards until the paper is this bright
  maxGain: 4,            // shading is lifted at most ×4 (noise grows with the gain)
  bandDepth: 0.25,       // corrections stay within this fraction of the page from an edge
  broadInterior: 0.05,   // regions with more than this share beyond the band are not edge artefacts
  maxDarkShare: 0.6,     // a dark region larger than this share of the page is never removed
  contentTile: 0.02,     // a tile holds text when this share of its dark pixels are strokes
  lineMinLength: 0.15,   // thin border lines run along at least this share of their side
  lineMaxDepth: 0.05,    // and lie within this share of the page from that edge
});

const SIDES = ['top', 'bottom', 'left', 'right'];
const extent = (box) => [box[2] - box[0] + 1, box[3] - box[1] + 1];
const boxOf = (comp, l) => [comp.x0[l], comp.y0[l], comp.x1[l], comp.y1[l]];
const horizontalSide = (s) => s === 'top' || s === 'bottom';

function median(hist, count) {
  let acc = 0;
  for (let v = 0; v < hist.length; v += 1) {
    acc += hist[v];
    if (acc >= count / 2) return v;
  }
  return hist.length - 1;
}

/** Sides a bounding box reaches (within `band` pixels of the image edge). */
function touchedSides(box, w, h, band) {
  const s = [];
  if (box[1] < band) s.push('top');
  if (box[3] >= h - band) s.push('bottom');
  if (box[0] < band) s.push('left');
  if (box[2] >= w - band) s.push('right');
  return s;
}

/**
 * Sides along which a component actually runs: the share of each side's
 * length where the component reaches the image edge (within `band`).
 */
function coveredSides(comp, l, w, h, band) {
  const out = [];
  for (const side of SIDES) {
    const len = horizontalSide(side) ? w : h;
    const [a0, a1] = horizontalSide(side) ? [comp.x0[l], comp.x1[l]] : [comp.y0[l], comp.y1[l]];
    let hits = 0;
    for (let a = a0; a <= a1; a += 1) {
      for (let d = 0; d < band; d += 1) {
        const [x, y] = side === 'top' ? [a, d] : side === 'bottom' ? [a, h - 1 - d] : side === 'left' ? [d, a] : [w - 1 - d, a];
        if (comp.labels[y * w + x] === l) {
          hits += 1;
          break;
        }
      }
    }
    if (hits > 0) out.push({ side, share: hits / len });
  }
  return out;
}

/** Sides that a region runs along (≥ 25% of the side), or the ones it touches. */
function mainSides(comp, l, w, h, band) {
  const cov = coveredSides(comp, l, w, h, band);
  const long = cov.filter((c) => c.share >= 0.25).map((c) => c.side);
  return long.length ? long : cov.map((c) => c.side);
}

/**
 * Where a region sits, in words the review screen shows: a side ("left"),
 * a corner ("top-left"), several sides ("top & right"), or "margins".
 */
export function placeOf(box, w, h, sides = []) {
  const [bw, bh] = extent(box);
  const long = sides.filter((s) => (horizontalSide(s) ? bw > 0.4 * w : bh > 0.4 * h));
  if (long.length === 4) return 'all four edges';
  if (long.length === 1) return long[0];
  if (long.length > 1) return SIDES.filter((s) => long.includes(s)).join(' & ');
  const cx = (box[0] + box[2]) / 2 / w;
  const cy = (box[1] + box[3]) / 2 / h;
  const v = cy < 0.25 ? 'top' : cy > 0.75 ? 'bottom' : '';
  const hz = cx < 0.25 ? 'left' : cx > 0.75 ? 'right' : '';
  if (v && hz) return `${v}-${hz}`;
  return v || hz || 'margins';
}

function depthFrom(side, box, w, h) {
  if (side === 'top') return box[3] + 1;
  if (side === 'bottom') return h - box[1];
  if (side === 'left') return box[2] + 1;
  return w - box[0];
}

/** Visit every pixel of component `l` (within its bounding box). */
function forEachPixel(comp, l, w, fn) {
  for (let y = comp.y0[l]; y <= comp.y1[l]; y += 1) {
    const row = y * w;
    for (let x = comp.x0[l]; x <= comp.x1[l]; x += 1) if (comp.labels[row + x] === l) fn(row + x, x, y);
  }
}

/** Share of a component's pixels lying deeper than the edge band from every side. */
function interiorShare(comp, l, w, h) {
  const dx = EDGE_LIMITS.bandDepth * w;
  const dy = EDGE_LIMITS.bandDepth * h;
  let interior = 0;
  forEachPixel(comp, l, w, (i, x, y) => {
    if (x > dx && x < w - dx && y > dy && y < h - dy) interior += 1;
  });
  return interior / comp.area[l];
}

/**
 * @param {object} p
 * @param {Uint8Array} p.L  full-resolution luma of the original page
 * @param {number} p.width
 * @param {number} p.height
 * @param {object} p.metrics  Phase 2 measurements (noise, strokeWidth, inkLevel)
 */
export function detectEdgeArtifacts({ L, width: w, height: h, metrics }) {
  const n = w * h;
  const timing = {};
  let tLast = performance.now();
  const mark = (k) => {
    const now = performance.now();
    timing[k] = Math.round(now - tLast);
    tLast = now;
  };
  const minSide = Math.min(w, h);
  const strokeWidth = metrics.strokeWidth || 3;
  const r = Math.max(clamp(Math.round(0.011 * minSide), 6, 40), Math.ceil(1.5 * strokeWidth) + 3);
  const B = closeGray(L, w, h, r);

  // Paper level, and how far the closing sits above the paper grain (it keeps
  // the brightest grain), both from the middle of the page.
  const pHist = new Uint32Array(256);
  let pCount = 0;
  const cx0 = Math.floor(w * 0.2);
  const cx1 = Math.ceil(w * 0.8);
  const cy0 = Math.floor(h * 0.2);
  const cy1 = Math.ceil(h * 0.8);
  for (let y = cy0; y < cy1; y += 1) for (let x = cx0; x < cx1; x += 1) { pHist[B[y * w + x]] += 1; pCount += 1; }
  const P = median(pHist, pCount);
  const plan = { width: w, height: h, r, B, P, ops: [], kept: [], skipped: null, timing };
  mark('background');
  if (!(P >= 90)) {
    plan.skipped = 'The page is too dark overall to tell its edges from its content.';
    return plan;
  }
  const noiseRaw = ((metrics.noise ?? 2) * P) / 255;
  const ink = clamp(Math.min(metrics.inkLevel ?? 0, P - 20), 0, 255);
  const delta = Math.max(12, 3 * noiseRaw);
  const biasHist = new Uint32Array(256);
  let biasCount = 0;
  for (let y = cy0; y < cy1; y += 2) {
    for (let x = cx0; x < cx1; x += 2) {
      const i = y * w + x;
      if (B[i] >= P - delta) { biasHist[Math.min(255, B[i] - L[i])] += 1; biasCount += 1; }
    }
  }
  const bias = Math.min(40, median(biasHist, biasCount));
  const dRel = Math.max(delta, 0.3 * (P - ink));
  const band = Math.max(3, Math.round(0.008 * minSide));
  const coreThr = P * EDGE_LIMITS.coreRatio;
  const deepThr = P * EDGE_LIMITS.deepRatio;
  const shadowThr = Math.min(P * EDGE_LIMITS.shadowRatio, P - Math.max(8, 2.5 * noiseRaw));
  Object.assign(plan, { noiseRaw, ink, delta, dRel, bias, band, coreThr, deepThr, shadowThr, strokeWidth });

  const removeOwner = new Int16Array(n); // op number for removed pixels
  const shadeOwner = new Int16Array(n);  // op number for lifted pixels
  const protect = new Uint8Array(n);     // text and kept marks: removals never touch these
  const addOp = (op) => {
    plan.ops.push(op);
    return plan.ops.length;
  };

  // --- Thin dark structures (text, lines, dots) ----------------------------
  const D = new Uint8Array(n);
  const dCut = bias + dRel;
  for (let i = 0; i < n; i += 1) if (L[i] < B[i] - dCut) D[i] = 1;
  const dc = labelComponents(D, w, h);

  // Typical character height, from components that look like text.
  const heights = [];
  for (let l = 1; l <= dc.count; l += 1) {
    const [cw, ch] = extent(boxOf(dc, l));
    if (dc.area[l] >= Math.max(10, strokeWidth * strokeWidth) && ch >= 4 && ch <= 0.15 * h && cw <= 0.3 * w
      && !touchedSides(boxOf(dc, l), w, h, band).length) heights.push(ch);
  }
  heights.sort((a, b) => a - b);
  const hChar = heights.length >= 5 ? heights[heights.length >> 1] : Math.max(12, Math.round(0.02 * minSide));
  const dotMax = Math.max(4, Math.round(0.5 * hChar));
  const speckArea = Math.max(4, Math.round(0.3 * strokeWidth * strokeWidth));
  const isoDist = Math.max(Math.round(1.2 * hChar), Math.round(0.02 * minSide));
  Object.assign(plan, { hChar, dotMax, isoDist });
  mark('strokes');

  const charLike = (l) => {
    const [cw, ch] = extent(boxOf(dc, l));
    const fill = dc.area[l] / (cw * ch);
    return ch >= 0.4 * hChar && ch <= 3 * hChar && cw <= 4 * hChar && fill > 0.06 && fill < 0.75;
  };

  // Where text-like marks sit (marks touching the image edge do not count).
  const textLike = new Uint8Array(n);
  for (let l = 1; l <= dc.count; l += 1) {
    if (charLike(l) && !touchedSides(boxOf(dc, l), w, h, 2).length) forEachPixel(dc, l, w, (i) => { textLike[i] = 1; });
  }
  const textSat = integralMask(textLike, w, h);
  const textNear = (box, d) => rectCount(textSat, w, h, box[0] - d, box[1] - d, box[2] + d, box[3] + d) > 0;

  // --- Large dark regions reaching an edge ---------------------------------
  const K = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (B[i] < coreThr) K[i] = 1;
  const kc = labelComponents(K, w, h);
  // Text inside a dark region is judged away from its outline (the outline
  // itself is a ramp, not text).
  const notK = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) notK[i] = 1 - K[i];
  const nearOutside = dilateMask(notK, w, h, 3);
  const tile = Math.max(16, 2 * r);
  const fillComps = [];
  const liftComps = new Set();
  for (let l = 1; l <= kc.count; l += 1) {
    const box = boxOf(kc, l);
    if (!touchedSides(box, w, h, band).length) continue; // dark content inside the page is never touched here
    const sides = mainSides(kc, l, w, h, band);
    const place = placeOf(box, w, h, sides);
    if (kc.area[l] > EDGE_LIMITS.maxDarkShare * n) {
      plan.kept.push({ type: 'dark-area', place, bbox: box, reason: 'A dark area covers most of the page, so it cannot be told apart from content. Kept.' });
      continue;
    }
    const tx0 = Math.floor(box[0] / tile);
    const ty0 = Math.floor(box[1] / tile);
    const tw = Math.floor(box[2] / tile) - tx0 + 1;
    const th = Math.floor(box[3] / tile) - ty0 + 1;
    const dark = new Int32Array(tw * th);
    const textPx = new Int32Array(tw * th);
    const [kw, kh] = extent(box);
    const marks = new Uint8Array(kw * kh);
    let deep = 0;
    let nearBlack = 0;
    forEachPixel(kc, l, w, (i, x, y) => {
      if (B[i] < deepThr) deep += 1;
      if (B[i] < 0.35 * P) nearBlack += 1;
      if (nearOutside[i]) return;
      const t = (Math.floor(y / tile) - ty0) * tw + Math.floor(x / tile) - tx0;
      dark[t] += 1;
      if (B[i] >= deepThr && L[i] < (B[i] - bias) * 0.65 && B[i] - bias - L[i] >= Math.max(delta, 0.12 * P)) {
        textPx[t] += 1;
        marks[(y - box[1]) * kw + x - box[0]] = 1;
      }
    });
    let tiles = 0;
    let textTiles = 0;
    for (let t = 0; t < tw * th; t += 1) {
      if (!dark[t]) continue;
      tiles += 1;
      if (textPx[t] >= Math.max(8, EDGE_LIMITS.contentTile * dark[t])) textTiles += 1;
    }
    // Outline: a border or background ends abruptly at the paper; a shadow fades.
    const ring = ringPixels(kc, l, w, h, 4);
    let ringShade = 0;
    for (const i of ring) if (B[i] < shadowThr) ringShade += 1;
    const fades = ring.length ? ringShade / ring.length > 0.5 : false;
    // Grain in a scanner bed also gives scattered dark pixels: text needs marks of letter size.
    let letters = 0;
    if (textTiles) {
      const mc = labelComponents(marks, kw, kh);
      for (let m = 1; m <= mc.count; m += 1) {
        const [cw, ch] = extent(boxOf(mc, m));
        if (ch >= 0.4 * hChar && ch <= 3 * hChar && cw >= 0.2 * hChar && cw <= 4 * hChar && mc.area[m] >= 0.4 * hChar * strokeWidth) letters += 1;
      }
    }
    // Nothing legible fits in a nearly black strip hardly deeper than one line of text.
    const strip = nearBlack >= 0.8 * kc.area[l] && Math.min(kw, kh) <= 1.5 * hChar;
    const hasText = !strip && letters >= 1 && textTiles >= Math.max(2, 0.05 * tiles);
    const interior = interiorShare(kc, l, w, h);
    if (interior > EDGE_LIMITS.broadInterior) {
      if (hasText || fades) {
        plan.kept.push({ type: 'dark-area', place, bbox: box, reason: 'A dark area reaches far into the page and contains or fades into content. Kept.' });
        continue;
      }
    }
    if (hasText || fades) liftComps.add(l);
    else fillComps.push({ l, box, sides, place, deepShare: deep / kc.area[l] });
  }

  mark('darkRegions');
  // Removed regions: borders, scanner background, corner marks.
  for (const { l, box, sides, place, deepShare } of fillComps) {
    const [bw, bh] = extent(box);
    if (!sides.length) continue;
    const corner = sides.some(horizontalSide) && sides.some((s) => !horizontalSide(s)) && bw < 0.4 * w && bh < 0.4 * h;
    const grey = deepShare < 0.5 && kc.area[l] > 0;
    const ring = sides.length >= 3;
    // How deep the region reaches: from its bounding box, or on average when it runs around the page.
    const depth = sides.length === 1
      ? depthFrom(sides[0], box, w, h)
      : Math.round(kc.area[l] / sides.reduce((sum, s) => sum + (horizontalSide(s) ? bw : bh), 0));
    const reachText = sides.length === 1 ? `up to ${depth} px from the edge` : `about ${depth} px deep`;
    const type = corner ? 'corner' : grey ? 'scanner-background' : 'dark-border';
    const id = addOp({
      type,
      place,
      bbox: box,
      action: 'removed',
      detail: corner
        ? `Dark mark in the ${place} corner (${bw} × ${bh} px), outside the text: replaced with clean paper.`
        : grey
          ? `Scanner background${ring ? ' around the page' : ''}, ${reachText}: replaced with clean paper.`
          : `Dark border${ring ? ' around the page' : ''}, ${reachText}: replaced with clean paper.`,
      area: kc.area[l],
    });
    forEachPixel(kc, l, w, (i) => { removeOwner[i] = id; });
  }

  // A black border can merge with the shadow beside it into one dark region:
  // the part too dark to lift (no readable text) that reaches the edge is a
  // border of its own and is removed.
  if (liftComps.size) {
    const deepMask = new Uint8Array(n);
    for (const l of liftComps) forEachPixel(kc, l, w, (i) => { if (B[i] < deepThr) deepMask[i] = 1; });
    const deepC = labelComponents(deepMask, w, h);
    for (let l = 1; l <= deepC.count; l += 1) {
      const box = boxOf(deepC, l);
      if (!touchedSides(box, w, h, band).length || deepC.area[l] < 4 * r * r) continue;
      const sides = mainSides(deepC, l, w, h, band);
      const id = addOp({
        type: 'dark-border',
        place: placeOf(box, w, h, sides),
        bbox: box,
        action: 'removed',
        detail: `Dark border next to a shadow, up to ${Math.min(...sides.map((s) => depthFrom(s, box, w, h)))} px from the edge: replaced with clean paper.`,
        area: deepC.area[l],
      });
      forEachPixel(deepC, l, w, (i) => { removeOwner[i] = id; });
    }
  }

  mark('borders');
  // --- Shading reaching an edge (edge and binding shadows) ------------------
  const removedSoFar = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (removeOwner[i]) removedSoFar[i] = 1;
  const besideRemoved = dilateMask(removedSoFar, w, h, 3);
  const S = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (removedSoFar[i] || besideRemoved[i]) continue;
    if (K[i] ? liftComps.has(kc.labels[i]) && B[i] >= deepThr : B[i] < shadowThr) S[i] = 1;
  }
  const sc = labelComponents(S, w, h);
  const nearRemoved4 = dilateMask(removedSoFar, w, h, 5);
  for (let l = 1; l <= sc.count; l += 1) {
    if (sc.area[l] < 4 * r * r) continue; // a small grey patch is not shading
    const box = boxOf(sc, l);
    let sides = touchedSides(box, w, h, band).length ? mainSides(sc, l, w, h, band) : [];
    if (!sides.length) {
      // Shading beside a removed border does not always reach the image edge itself.
      let adjacent = false;
      forEachPixel(sc, l, w, (i) => { if (nearRemoved4[i]) adjacent = true; });
      if (!adjacent) continue;
      sides = SIDES.filter((s) => depthFrom(s, box, w, h) < EDGE_LIMITS.bandDepth * (horizontalSide(s) ? h : w));
    }
    const place = placeOf(box, w, h, sides);
    if (interiorShare(sc, l, w, h) > EDGE_LIMITS.broadInterior) {
      plan.kept.push({ type: 'broad-shading', place, bbox: box, reason: 'Shading reaches far into the page, so it is left to the page-wide illumination correction.' });
      continue;
    }
    let minB = 255;
    let strong = 0;
    forEachPixel(sc, l, w, (i) => {
      if (B[i] < minB) minB = B[i];
      if (B[i] < P * EDGE_LIMITS.shadowMinRatio) strong += 1;
    });
    if (strong < Math.max(2 * r * r, EDGE_LIMITS.shadowMinShare * sc.area[l])) {
      // Lifting a slight tone in one place would leave a visible patch.
      plan.kept.push({ type: 'paper-tone', place, bbox: box, reason: 'The paper is only slightly darker here. This is evened out by the page-wide enhancement, not by edge cleaning.' });
      continue;
    }
    const [bw, bh] = extent(box);
    const along = (s) => (horizontalSide(s) ? bw / w : bh / h);
    const deepOf = (s) => depthFrom(s, box, w, h) / (horizontalSide(s) ? h : w);
    // Judge the shape from the sides it lies along (it may be separated from
    // the image edge by a removed border).
    const near = SIDES.filter((s) => deepOf(s) <= EDGE_LIMITS.bandDepth);
    const main = near.sort((a, b) => along(b) - along(a))[0];
    const binding = Boolean(main) && !horizontalSide(main) && along(main) >= 0.6 && deepOf(main) >= 0.03
      && near.every((s) => s === main || along(s) < 0.3);
    const id = addOp({
      type: binding ? 'binding-shadow' : 'edge-shadow',
      place: binding ? main : place,
      bbox: box,
      action: 'corrected',
      detail: `${binding ? 'Binding shadow' : 'Edge shading'}: the paper darkens to ${Math.round((100 * minB) / P)}% of its normal brightness${main ? `, up to ${Math.round(100 * deepOf(main))}% into the page` : ''}. Lifted to the paper level; text inside keeps its contrast.`,
      area: sc.area[l],
    });
    forEachPixel(sc, l, w, (i) => { shadeOwner[i] = id; });
  }
  // Follow each corrected shadow outwards to where the paper is clean again, so
  // the correction ends without a visible step.
  if (plan.ops.some((op) => op.action === 'corrected')) {
    const seed = new Uint8Array(n);
    const weak = new Uint8Array(n);
    const weakThr = Math.min(P * EDGE_LIMITS.weakRatio, P - 3);
    for (let i = 0; i < n; i += 1) {
      if (shadeOwner[i]) seed[i] = 1;
      else if (B[i] < weakThr && B[i] >= coreThr && !removedSoFar[i]) weak[i] = 1;
    }
    const grown = geodesicGrow(seed, weak, w, h, 4 * r);
    for (let i = 0; i < n; i += 1) if (seed[i]) grown[i] = 0;
    propagateOwner(shadeOwner, grown, w, h);
  }
  // The darkest core of a lifted shadow (beyond a ×4 lift) is paper-coloured.
  for (const l of liftComps) {
    forEachPixel(kc, l, w, (i) => {
      if (B[i] >= deepThr || shadeOwner[i] || removeOwner[i]) return;
      const near = shadeOwnerNear(shadeOwner, i, w, h, 2 * r);
      if (near) removeOwner[i] = near;
    });
  }

  mark('shading');
  // --- Strokes touching a removed region --------------------------------------
  // Trimmed next to the border only (a few pixels). A mark that reaches well
  // away from the border and is shaped like a character is kept whole.
  const reach = Math.max(3, Math.round(1.5 * strokeWidth));
  const removed0 = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (removeOwner[i]) removed0[i] = 1;
  // Between a removed border and the shadow beside it lies a narrow, still dark
  // seam that belongs to neither: it goes with the border.
  const besideBorder = dilateMask(removed0, w, h, 5);
  const seam = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (besideBorder[i] && K[i] && !removed0[i] && !shadeOwner[i] && !D[i]) seam[i] = 1;
  propagateOwner(removeOwner, seam, w, h);
  for (let i = 0; i < n; i += 1) if (removeOwner[i]) removed0[i] = 1;
  const nearRemoved = dilateMask(removed0, w, h, 1);
  const touching = new Set();
  for (let i = 0; i < n; i += 1) if (D[i] && nearRemoved[i]) touching.add(dc.labels[i]);
  const consumed = new Set(touching);
  const trimAllowed = new Uint8Array(n);
  for (const l of touching) forEachPixel(dc, l, w, (i) => { trimAllowed[i] = 1; });
  const trimmed = geodesicGrow(removed0, trimAllowed, w, h, reach);
  const extra = new Uint8Array(n);
  const borderTail = new Set();
  // Teeth of a ragged border: shallow, lying flat against it, with no text beside
  // them (a letter glued to the border reaches further out or has neighbours).
  const shallow = dilateMask(removed0, w, h, Math.max(4, Math.round(0.35 * hChar)));
  const otherText = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (textLike[i] && !touching.has(dc.labels[i])) otherText[i] = 1;
  const otherSat = integralMask(otherText, w, h);
  const isTooth = (l) => {
    let outside = 0;
    const contact = new Set();
    const box = boxOf(dc, l);
    const tall = box[3] - box[1] >= box[2] - box[0];
    forEachPixel(dc, l, w, (i, x, y) => {
      if (!shallow[i]) outside += 1;
      if (nearRemoved[i]) contact.add(tall ? y : x);
    });
    if (outside || contact.size < 0.6 * Math.max(...extent(box))) return false;
    const d = Math.round(1.2 * hChar);
    return rectCount(otherSat, w, h, box[0] - d, box[1] - d, box[2] + d, box[3] + d) === 0;
  };
  for (const l of touching) {
    if (isTooth(l)) {
      forEachPixel(dc, l, w, (i) => { extra[i] = 1; });
      continue;
    }
    let left = 0;
    forEachPixel(dc, l, w, (i) => { if (!trimmed[i]) left += 1; });
    if (!left) {
      forEachPixel(dc, l, w, (i) => { extra[i] = 1; }); // a fringe of the border
      continue;
    }
    const [cw, ch] = extent(boxOf(dc, l));
    if (charLike(l) && left >= 0.3 * dc.area[l]) {
      forEachPixel(dc, l, w, (i) => { protect[i] = 1; });
      plan.kept.push({ type: 'character', place: placeOf(boxOf(dc, l), w, h), bbox: boxOf(dc, l), reason: 'A mark shaped like a character touches the removed border; it was kept whole.' });
    } else if (Math.max(cw, ch) <= 3 * dotMax && left <= dotMax * dotMax) {
      forEachPixel(dc, l, w, (i) => { extra[i] = 1; }); // ragged bits of the border
    } else {
      const continues = touchedSides(boxOf(dc, l), w, h, 2).length > 0; // the border may go on as a thinner line
      if (continues) {
        consumed.delete(l);
        borderTail.add(l);
      }
      forEachPixel(dc, l, w, (i) => { if (trimmed[i] && !removed0[i]) extra[i] = 1; else if (!continues) protect[i] = 1; });
    }
  }
  // The anti-aliased rim of a removed region (never text).
  const rim = dilateMask(removed0, w, h, 2);
  for (let i = 0; i < n; i += 1) {
    if (!removed0[i] && rim[i] && !protect[i] && !D[i] && L[i] < P - delta) extra[i] = 1;
  }
  propagateOwner(removeOwner, extra, w, h);

  mark('trim');
  // --- Thin border lines along an edge ---------------------------------------
  for (let l = 1; l <= dc.count; l += 1) {
    if (consumed.has(l)) continue;
    const box = boxOf(dc, l);
    const sides = touchedSides(box, w, h, band);
    let anyLine = false;
    if (!sides.length) continue;
    // A line that carries on well inside the page belongs to a printed table or frame.
    const zx = EDGE_LIMITS.lineMaxDepth * w;
    const zy = EDGE_LIMITS.lineMaxDepth * h;
    const inner = [w, h, -1, -1];
    forEachPixel(dc, l, w, (i, x, y) => {
      if (x < zx || x >= w - zx || y < zy || y >= h - zy || removeOwner[i]) return;
      if (x < inner[0]) inner[0] = x;
      if (x > inner[2]) inner[2] = x;
      if (y < inner[1]) inner[1] = y;
      if (y > inner[3]) inner[3] = y;
    });
    if (inner[2] - inner[0] > 0.12 * w || inner[3] - inner[1] > 0.12 * h) {
      consumed.add(l);
      forEachPixel(dc, l, w, (i) => { if (!removeOwner[i]) protect[i] = 1; });
      plan.kept.push({ type: 'frame-line', place: placeOf(box, w, h, sides), bbox: box, reason: 'Lines reaching the edge continue inside the page, as in a printed table or frame. Kept.' });
      continue;
    }
    for (const side of sides) {
      const depth = Math.ceil(EDGE_LIMITS.lineMaxDepth * (horizontalSide(side) ? h : w));
      const inZone = (x, y) => (side === 'top' ? y < depth : side === 'bottom' ? y >= h - depth : side === 'left' ? x < depth : x >= w - depth);
      const len = horizontalSide(side) ? w : h;
      const cover = new Uint8Array(len);
      forEachPixel(dc, l, w, (i, x, y) => { if (inZone(x, y)) cover[horizontalSide(side) ? x : y] = 1; });
      let covered = 0;
      for (let k = 0; k < len; k += 1) covered += cover[k];
      if (covered < (borderTail.has(l) ? 2 * hChar : Math.max(EDGE_LIMITS.lineMinLength * len, 6 * hChar))) continue;
      const id = addOp({
        type: 'border-line',
        place: side,
        bbox: box,
        action: 'removed',
        detail: `Thin dark line along the ${side} edge (${covered} px long): removed along the line only; anything attached to it was kept.`,
        area: 0,
      });
      plan.ops[id - 1].area = corridorRemove(dc, l, horizontalSide(side), w, h, removeOwner, id, inZone);
      plan.ops[id - 1].area += removeRaggedBits(dc, l, w, h, removeOwner, id, inZone, hChar, textNear);
      anyLine = true;
    }
    if (anyLine) {
      consumed.add(l);
      forEachPixel(dc, l, w, (i) => { if (!removeOwner[i]) protect[i] = 1; });
    }
  }
  // Solid scraps lying flat against the image edge (the rest of a page or of the
  // scanner lid). A letter cut off by the edge is not solid or has text beside it.
  const edgeMarks = new Map();
  const tables = plan.kept.filter((k) => k.type === 'frame-line').map((k) => k.bbox);
  for (let l = 1; l <= dc.count; l += 1) {
    if (consumed.has(l)) continue;
    const box = boxOf(dc, l);
    const side = touchedSides(box, w, h, 2)[0];
    if (!side) continue;
    const [cw, ch] = extent(box);
    const along = horizontalSide(side) ? cw : ch;
    const depth = horizontalSide(side) ? ch : cw;
    if (Math.max(cw, ch) <= dotMax) continue; // judged as a dot below
    const contact = new Set();
    forEachPixel(dc, l, w, (i, x, y) => { if (depthFrom(side, [x, y, x, y], w, h) <= 3) contact.add(horizontalSide(side) ? x : y); });
    const solid = dc.area[l] / (cw * ch) >= 0.55 && contact.size >= 0.6 * along && isBlob(dc, l, w, strokeWidth);
    const inTable = tables.some((t) => box[0] <= t[2] && box[2] >= t[0] && box[1] <= t[3] && box[3] >= t[1]);
    if (solid && !inTable && along >= 2 * strokeWidth && depth <= 1.5 * hChar && !textNear(box, Math.round(1.2 * hChar))) {
      if (!edgeMarks.has(side)) edgeMarks.set(side, addOp({ type: 'edge-marks', place: side, bbox: [...box], action: 'removed', detail: '', area: 0, count: 0 }));
      const id = edgeMarks.get(side);
      const op = plan.ops[id - 1];
      op.count += 1;
      op.area += dc.area[l];
      op.bbox = [Math.min(op.bbox[0], box[0]), Math.min(op.bbox[1], box[1]), Math.max(op.bbox[2], box[2]), Math.max(op.bbox[3], box[3])];
      forEachPixel(dc, l, w, (i) => { removeOwner[i] = id; });
      consumed.add(l);
    } else if (along >= hChar || depth >= hChar) {
      plan.kept.push({ type: 'edge-mark', place: placeOf(box, w, h, [side]), bbox: box, reason: `A mark touches the ${side} edge. It may be a letter cut off by the scan, so it was kept.` });
    }
  }
  for (const id of edgeMarks.values()) {
    const op = plan.ops[id - 1];
    op.detail = `${op.count} solid dark mark${op.count === 1 ? '' : 's'} lying against the ${op.place} edge, away from any text: removed.`;
  }
  // Lines along an edge that do not reach it may be printed frames: kept.
  for (let l = 1; l <= dc.count; l += 1) {
    if (consumed.has(l)) continue;
    const box = boxOf(dc, l);
    const [cw, ch] = extent(box);
    const horizontal = cw >= Math.max(EDGE_LIMITS.lineMinLength * w, 6 * hChar) && ch <= 3 * r;
    const vertical = ch >= Math.max(EDGE_LIMITS.lineMinLength * h, 6 * hChar) && cw <= 3 * r;
    if (!horizontal && !vertical) continue;
    const side = horizontal
      ? (box[1] < EDGE_LIMITS.lineMaxDepth * h ? 'top' : box[3] > (1 - EDGE_LIMITS.lineMaxDepth) * h ? 'bottom' : null)
      : (box[0] < EDGE_LIMITS.lineMaxDepth * w ? 'left' : box[2] > (1 - EDGE_LIMITS.lineMaxDepth) * w ? 'right' : null);
    if (!side) continue;
    consumed.add(l);
    forEachPixel(dc, l, w, (i) => { protect[i] = 1; });
    plan.kept.push({ type: 'frame-line', place: side, bbox: box, reason: `A line runs along the ${side} edge with clean paper between it and the edge. It may be a printed frame or rule, so it was kept.` });
  }

  mark('lines');
  // --- Isolated dots ---------------------------------------------------------
  // A dot goes only if nothing else is marked anywhere near it: pulli,
  // punctuation and diacritics always sit next to their letters.
  const L3 = boxBlur(L, w, h, 1);
  const lenCut = bias + Math.max(6, 1.5 * noiseRaw);
  const lenient = new Uint8Array(n);
  const isSpeck = new Uint8Array(dc.count + 1);
  for (let l = 1; l <= dc.count; l += 1) if (dc.area[l] <= speckArea) isSpeck[l] = 1;
  for (let i = 0; i < n; i += 1) {
    if (removeOwner[i]) continue;
    if (L3[i] < B[i] - lenCut && !(D[i] && isSpeck[dc.labels[i]])) lenient[i] = 1;
  }
  const lenSat = integralMask(lenient, w, h);
  // Rows of dots (leaders, ellipses) and dots between words on a line are print.
  const small = [];
  for (let l = 1; l <= dc.count; l += 1) {
    const box = boxOf(dc, l);
    const size = Math.max(...extent(box));
    if (size <= dotMax && !consumed.has(l)) small.push({ l, size, x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2 });
  }
  small.sort((a, b) => a.y - b.y);
  const inRow = new Set();
  for (let a = 0; a < small.length; a += 1) {
    for (let b = a + 1; b < small.length && small[b].y - small[a].y <= 0.35 * hChar; b += 1) {
      const ratio = small[a].size / small[b].size;
      if (ratio < 0.5 || ratio > 2 || Math.abs(small[a].x - small[b].x) > 6 * hChar) continue;
      inRow.add(small[a].l);
      inRow.add(small[b].l);
    }
  }
  const onTextLine = (box) => {
    const y0 = Math.round((box[1] + box[3]) / 2 - 0.7 * hChar);
    const y1 = Math.round((box[1] + box[3]) / 2 + 0.3 * hChar);
    const reachX = Math.round(0.4 * w);
    return rectCount(textSat, w, h, box[0] - reachX, y0, box[0] - 1, y1) > 0 && rectCount(textSat, w, h, box[2] + 1, y0, box[2] + reachX, y1) > 0;
  };
  let printedDots = 0;
  const dotGroups = new Map();
  for (let l = 1; l <= dc.count; l += 1) {
    if (consumed.has(l)) continue;
    const box = boxOf(dc, l);
    const [cw, ch] = extent(box);
    if (Math.max(cw, ch) > dotMax) continue;
    const own = rectCount(lenSat, w, h, box[0] - 2, box[1] - 2, box[2] + 2, box[3] + 2);
    const around = rectCount(lenSat, w, h, box[0] - isoDist, box[1] - isoDist, box[2] + isoDist, box[3] + isoDist);
    if (around - own > 2) continue; // something nearby: a letter, pulli, punctuation or a faint stroke
    if (inRow.has(l) || onTextLine(box)) {
      printedDots += 1;
      continue;
    }
    const place = placeOf(box, w, h);
    if (!dotGroups.has(place)) {
      dotGroups.set(place, addOp({ type: 'dots', place, bbox: [...box], action: 'removed', detail: '', area: 0, dots: [] }));
    }
    const id = dotGroups.get(place);
    const op = plan.ops[id - 1];
    op.dots.push(box);
    op.area += dc.area[l];
    op.bbox = [Math.min(op.bbox[0], box[0]), Math.min(op.bbox[1], box[1]), Math.max(op.bbox[2], box[2]), Math.max(op.bbox[3], box[3])];
    forEachPixel(dc, l, w, (i) => { removeOwner[i] = id; });
  }
  for (const id of dotGroups.values()) {
    const op = plan.ops[id - 1];
    op.count = op.dots.length;
    op.detail = `${op.count} isolated dot${op.count === 1 ? '' : 's'} with no other mark within ${isoDist} px: removed.`;
  }

  plan.printedDots = printedDots;

  // Every remaining stroke keeps its exact pixels.
  for (let i = 0; i < n; i += 1) if (D[i]) protect[i] = removeOwner[i] ? 0 : 1;

  mark('dots');
  Object.assign(plan, { removeOwner, shadeOwner, protect });
  return plan;
}

/** Pixels just outside component `l` (within `d` pixels of it). */
function ringPixels(comp, l, w, h, d) {
  const out = [];
  const x0 = Math.max(0, comp.x0[l] - d);
  const x1 = Math.min(w - 1, comp.x1[l] + d);
  const y0 = Math.max(0, comp.y0[l] - d);
  const y1 = Math.min(h - 1, comp.y1[l] + d);
  // Sample: a pixel at distance exactly d (horizontally or vertically) from the component.
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const i = y * w + x;
      if (comp.labels[i] === l) continue;
      const hit = (xx, yy) => xx >= 0 && yy >= 0 && xx < w && yy < h && comp.labels[yy * w + xx] === l;
      if (hit(x - d, y) || hit(x + d, y) || hit(x, y - d) || hit(x, y + d)) {
        if (!hit(x - 1, y) && !hit(x + 1, y) && !hit(x, y - 1) && !hit(x, y + 1)) out.push(i);
      }
    }
  }
  return out;
}

function shadeOwnerNear(owner, i, w, h, d) {
  const x = i % w;
  const y = (i - x) / w;
  for (let k = 1; k <= d; k += 2) {
    for (const [dx, dy] of [[k, 0], [-k, 0], [0, k], [0, -k]]) {
      const xx = x + dx;
      const yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h && owner[yy * w + xx]) return owner[yy * w + xx];
    }
  }
  return 0;
}

/** Give unowned pixels of `mask` the owner of the nearest owned pixel (breadth-first). */
function propagateOwner(owner, mask, w, h) {
  let frontier = [];
  for (let i = 0; i < owner.length; i += 1) if (owner[i] && hasMaskedNeighbour(mask, i, w, h)) frontier.push(i);
  while (frontier.length) {
    const next = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = yy * w + xx;
          if (mask[j] && !owner[j]) {
            owner[j] = owner[i];
            next.push(j);
          }
        }
      }
    }
    frontier = next;
  }
}

function hasMaskedNeighbour(mask, i, w, h) {
  const x = i % w;
  const y = (i - x) / w;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const xx = x + dx;
      const yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h && mask[yy * w + xx]) return true;
    }
  }
  return false;
}

/**
 * Remove a thin line only along its own course: per column (or row) the
 * line's centre is tracked with a running median and only pixels within its
 * typical thickness are removed, so a character touching the line keeps
 * everything that sticks out. `inZone(x, y)` limits the search to the edge band.
 */
function corridorRemove(dc, l, horizontal, w, h, owner, id, inZone) {
  const [a0, a1] = horizontal ? [dc.x0[l], dc.x1[l]] : [dc.y0[l], dc.y1[l]];
  const [b0, b1] = horizontal ? [dc.y0[l], dc.y1[l]] : [dc.x0[l], dc.x1[l]];
  const len = a1 - a0 + 1;
  const centre = new Float32Array(len).fill(NaN);
  const thick = new Float32Array(len);
  const at = (a, b) => (horizontal ? b * w + a : a * w + b);
  const zone = (a, b) => (horizontal ? inZone(a, b) : inZone(b, a));
  for (let a = a0; a <= a1; a += 1) {
    let s = 0;
    let c = 0;
    for (let b = b0; b <= b1; b += 1) {
      if (zone(a, b) && dc.labels[at(a, b)] === l) {
        s += b;
        c += 1;
      }
    }
    if (c) {
      centre[a - a0] = s / c;
      thick[a - a0] = c;
    }
  }
  const win = Math.max(15, Math.round(len / 40));
  let removed = 0;
  for (let a = a0; a <= a1; a += 1) {
    const k = a - a0;
    const vals = [];
    const widths = [];
    for (let j = Math.max(0, k - win); j <= Math.min(len - 1, k + win); j += 1) if (Number.isFinite(centre[j])) { vals.push(centre[j]); widths.push(thick[j]); }
    if (!vals.length) continue;
    vals.sort((x, y) => x - y);
    widths.sort((x, y) => x - y);
    const c = vals[vals.length >> 1];
    const half = widths[widths.length >> 1] / 2 + 1.5; // the local thickness: borders are often wedge-shaped
    for (let b = Math.max(b0, Math.floor(c - half)); b <= Math.min(b1, Math.ceil(c + half)); b += 1) {
      const i = at(a, b);
      if (zone(a, b) && dc.labels[i] === l && !owner[i]) {
        owner[i] = id;
        removed += 1;
      }
    }
  }
  return removed;
}

/** Small uneven bits left on a removed line go with it, unless text is beside them. */
function removeRaggedBits(dc, l, w, h, owner, id, inZone, hChar, textNear) {
  const x0 = dc.x0[l];
  const y0 = dc.y0[l];
  const bw = dc.x1[l] - x0 + 1;
  const bh = dc.y1[l] - y0 + 1;
  const left = new Uint8Array(bw * bh);
  forEachPixel(dc, l, w, (i, x, y) => { if (!owner[i] && inZone(x, y)) left[(y - y0) * bw + x - x0] = 1; });
  const bits = labelComponents(left, bw, bh);
  let removed = 0;
  for (let k = 1; k <= bits.count; k += 1) {
    const box = [bits.x0[k] + x0, bits.y0[k] + y0, bits.x1[k] + x0, bits.y1[k] + y0];
    const [cw, ch] = extent(box);
    if (Math.min(cw, ch) > 0.5 * hChar || Math.max(cw, ch) > 3 * hChar || textNear(box, Math.round(0.8 * hChar))) continue;
    forEachPixel(bits, k, bw, (j, x, y) => { owner[(y + y0) * w + x + x0] = id; });
    removed += bits.area[k];
  }
  return removed;
}

/**
 * True for a filled blob: thicker somewhere than any pen or print stroke, and
 * without holes. Letters, even cut in half by the edge, are made of strokes.
 */
function isBlob(comp, l, pageWidth, strokeWidth) {
  const bw = comp.x1[l] - comp.x0[l] + 1;
  const bh = comp.y1[l] - comp.y0[l] + 1;
  const need = Math.max(5, Math.ceil(2.2 * strokeWidth));
  const own = new Uint8Array(bw * bh);
  forEachPixel(comp, l, pageWidth, (i, x, y) => { own[(y - comp.y0[l]) * bw + x - comp.x0[l]] = 1; });
  const sat = integralMask(own, bw, bh);
  let thick = false;
  for (let y = 0; y + need <= bh && !thick; y += 1) {
    for (let x = 0; x + need <= bw; x += 1) {
      if (own[y * bw + x] && rectCount(sat, bw, bh, x, y, x + need - 1, y + need - 1) === need * need) { thick = true; break; }
    }
  }
  if (!thick) return false;
  // Holes: background that does not reach the blob's bounding box.
  const inverse = new Uint8Array(bw * bh);
  for (let j = 0; j < own.length; j += 1) inverse[j] = own[j] ? 0 : 1;
  const holes = labelComponents(inverse, bw, bh);
  for (let k = 1; k <= holes.count; k += 1) {
    if (holes.area[k] >= strokeWidth * strokeWidth && holes.x0[k] > 0 && holes.y0[k] > 0 && holes.x1[k] < bw - 1 && holes.y1[k] < bh - 1) return false;
  }
  return true;
}
