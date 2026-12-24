import { luma, fillGrid, upsampleGrid, dilateMask, clamp, resizeGray } from '../ops.js';
import { boxBlur, labelComponents } from './morphology.js';
import { detectEdgeArtifacts, EDGE_LIMITS } from './detectArtifacts.js';

/**
 * Phase 3: clean the edges of one page.
 *
 *   detect (detectArtifacts.js) → compose the cleaned page → validate every
 *   operation → undo the operations that fail → report
 *
 * Works on the original colour page at full resolution, before Phase 2
 * enhancement, so Phase 2 measures and enhances a page whose borders and
 * shadows no longer distort its statistics. Nothing is cropped or resized:
 * the page keeps its exact dimensions. Removed areas become paper of the
 * page's own colour and brightness (with its natural grain), and corrected
 * shadows are lifted multiplicatively, so text inside them keeps its
 * contrast ratio.
 */

export const OPERATION_LABELS = Object.freeze({
  'dark-border': 'Dark border removal',
  'scanner-background': 'Scanner background removal',
  corner: 'Corner artefact removal',
  'border-line': 'Thin border line removal',
  'edge-marks': 'Edge mark removal',
  dots: 'Isolated dot removal',
  'edge-shadow': 'Edge shadow correction',
  'binding-shadow': 'Binding shadow correction',
});

const FILL_TYPES = new Set(['dark-border', 'scanner-background', 'corner']);
const THIN_TYPES = new Set(['border-line', 'edge-marks', 'dots']);
const SIDE_NAMES = ['top', 'bottom', 'left', 'right'];

/** Detection runs on a reduced copy above this size; pixels are always changed at full resolution. */
const DETECT_MAX_PIXELS = 10_000_000;

/**
 * Bring a plan made on a reduced copy back to full resolution: maps are
 * scaled (owners by nearest neighbour, the background smoothly), protected
 * text is widened by a pixel or two, and removals never overlap it.
 */
async function upscalePlan(plan, w, h) {
  const { width: sw, height: sh } = plan;
  const fx = sw / w;
  const fy = sh / h;
  const n = w * h;
  const scaleBy = w / sw;
  const B = await upsampleGrid(plan.B, sw, sh, w, h);
  const removeOwner = new Int16Array(n);
  const shadeOwner = new Int16Array(n);
  const protect0 = new Uint8Array(n);
  for (let y = 0; y < h; y += 1) {
    const srow = Math.min(sh - 1, Math.floor(y * fy)) * sw;
    for (let x = 0; x < w; x += 1) {
      const s = srow + Math.min(sw - 1, Math.floor(x * fx));
      const i = y * w + x;
      removeOwner[i] = plan.removeOwner[s];
      shadeOwner[i] = plan.shadeOwner[s];
      protect0[i] = plan.protect[s];
    }
  }
  const protect = dilateMask(protect0, w, h, Math.ceil(scaleBy));
  for (let i = 0; i < n; i += 1) if (protect[i]) removeOwner[i] = 0;
  const sc = (b) => b.map((v) => Math.round(v * scaleBy));
  return {
    ...plan,
    width: w,
    height: h,
    B,
    removeOwner,
    shadeOwner,
    protect,
    r: Math.round(plan.r * scaleBy),
    hChar: Math.round(plan.hChar * scaleBy),
    detectScale: 1 / scaleBy,
    ops: plan.ops.map((op) => ({ ...op, bbox: sc(op.bbox), area: Math.round(op.area * scaleBy * scaleBy), dots: op.dots?.map(sc) })),
    kept: plan.kept.map((k) => ({ ...k, bbox: sc(k.bbox) })),
  };
}

/** Deterministic Gaussian noise (paper grain for filled areas). */
function grain(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(next() + 1e-12)) * Math.cos(2 * Math.PI * next());
}

/** Median colour of clean paper in the middle of the page. */
function paperColour(rgb, L, plan) {
  const { width: w, height: h, B, P, delta } = plan;
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let count = 0;
  for (let y = Math.floor(h * 0.15); y < h * 0.85; y += 2) {
    for (let x = Math.floor(w * 0.15); x < w * 0.85; x += 2) {
      const i = y * w + x;
      if (B[i] >= P - delta && L[i] >= B[i] - delta / 2) {
        for (let c = 0; c < 3; c += 1) hist[c][rgb[i * 3 + c]] += 1;
        count += 1;
      }
    }
  }
  const med = (hh) => {
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hh[v];
      if (acc >= count / 2) return v;
    }
    return 255;
  };
  const c = count ? hist.map(med) : [P, P, P];
  return { rgb: c, level: Math.max(1, (c[0] * 299 + c[1] * 587 + c[2] * 114) / 1000) };
}

/** Build the cleaned page with the given operations switched off. */
async function compose(rgb, L, plan, disabled, paper) {
  const { width: w, height: h, B, P, r, bias, removeOwner, shadeOwner, protect, coreThr, deepThr, noiseRaw } = plan;
  const n = w * h;
  const active = (o) => o > 0 && !disabled.has(o);

  // Removed pixels (and the anti-aliased rim of thin marks), never protected text.
  const rem = new Uint8Array(n);
  const thin = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const o = removeOwner[i];
    if (active(o)) {
      rem[i] = 1;
      if (THIN_TYPES.has(plan.ops[o - 1].type)) thin[i] = 1;
    }
  }
  const thinRim = dilateMask(thin, w, h, 1);
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (rem[i] || (thinRim[i] && !protect[i])) alpha[i] = 255;
  }
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (alpha[i]) solid[i] = 1;
  const feather = dilateMask(solid, w, h, 1);
  for (let i = 0; i < n; i += 1) if (feather[i] && !alpha[i] && !protect[i]) alpha[i] = 110;

  // Shading: gain P/B inside corrected regions, fading out smoothly around them.
  const shade = new Uint8Array(n);
  let anyShade = false;
  for (let i = 0; i < n; i += 1) {
    if (active(shadeOwner[i]) && !rem[i]) {
      shade[i] = 1;
      anyShade = true;
    }
  }
  const gain = new Float32Array(n).fill(1);
  if (anyShade) {
    const grown = dilateMask(shade, w, h, r);
    for (let i = 0; i < n; i += 1) grown[i] = grown[i] ? 255 : 0;
    const W = boxBlur(grown, w, h, r);
    for (let i = 0; i < n; i += 1) {
      if (!W[i]) continue;
      if (!shade[i] && B[i] < coreThr) continue; // dark content next to the shading is not ours to lift
      if (B[i] < deepThr) continue;
      // The closing sits `bias` above the mean paper grain; lift the mean to the paper's mean.
      const f = Math.min(EDGE_LIMITS.maxGain, (P - bias) / Math.max(1, B[i] - bias));
      if (f > 1) gain[i] = 1 + ((f - 1) * W[i]) / 255;
    }
  }

  // Paper level to put back where something was removed: the surrounding
  // (corrected) background, interpolated into the removed areas.
  let paperMap = null;
  if (solid.some((v) => v)) {
    const cell = Math.max(8, r);
    const gw = Math.ceil(w / cell);
    const gh = Math.ceil(h / cell);
    const sum = new Float64Array(gw * gh);
    const cnt = new Int32Array(gw * gh);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        if (solid[i] || protect[i] || B[i] < coreThr) continue;
        const g = Math.floor(y / cell) * gw + Math.floor(x / cell);
        sum[g] += (B[i] - bias) * gain[i];
        cnt[g] += 1;
      }
    }
    const grid = Array.from(sum, (s, g) => (cnt[g] >= 0.15 * cell * cell ? Math.min(255, s / cnt[g]) : NaN));
    paperMap = await upsampleGrid(fillGrid(grid, gw, gh, Math.max(gw, gh), P - bias), gw, gh, w, h);
  }

  const out = new Uint8Array(rgb.length);
  const noise = grain(w * 7919 + h);
  const sigma = Math.min(6, noiseRaw);
  let changed = 0;
  for (let i = 0, j = 0; i < n; i += 1, j += 3) {
    const g = gain[i];
    const a = alpha[i];
    if (g === 1 && a === 0) {
      out[j] = rgb[j];
      out[j + 1] = rgb[j + 1];
      out[j + 2] = rgb[j + 2];
      continue;
    }
    changed += 1;
    let c0 = rgb[j] * g;
    let c1 = rgb[j + 1] * g;
    let c2 = rgb[j + 2] * g;
    if (a) {
      const k = paperMap[i] / paper.level;
      const gr = sigma ? noise() * sigma : 0;
      const t = a / 255;
      c0 = c0 * (1 - t) + (paper.rgb[0] * k + gr) * t;
      c1 = c1 * (1 - t) + (paper.rgb[1] * k + gr) * t;
      c2 = c2 * (1 - t) + (paper.rgb[2] * k + gr) * t;
    }
    out[j] = clamp(Math.round(c0), 0, 255);
    out[j + 1] = clamp(Math.round(c1), 0, 255);
    out[j + 2] = clamp(Math.round(c2), 0, 255);
  }
  return { rgb: out, luma: luma(out, w, h), alpha, gain, changed };
}

/**
 * Check every active operation against the original; returns the ids that
 * fail and why. A failing operation is undone and the page composed again.
 */
function validate(plan, L, result, disabled, charGuard) {
  const { width: w, height: h, B, removeOwner, shadeOwner, dRel, bias, noiseRaw, coreThr, protect } = plan;
  const n = w * h;
  const failing = new Map();
  const outL = result.luma;

  // 1. Characters are never touched by a removal.
  for (let i = 0; i < n; i += 1) {
    if (charGuard[i] && result.alpha[i]) {
      const o = removeOwner[i];
      if (o && !disabled.has(o)) failing.set(o, 'it would have touched a mark shaped like a character');
    }
  }

  // 2. Lifting shadows must not turn grain into new marks.
  const shadeStats = new Map();
  for (let i = 0; i < n; i += 1) {
    const o = shadeOwner[i];
    if (!o || disabled.has(o)) continue;
    let s = shadeStats.get(o);
    if (!s) shadeStats.set(o, (s = { area: 0, marks: 0 }));
    s.area += 1;
    const g = result.gain[i];
    if (L[i] >= B[i] - bias - dRel / 2 && outL[i] < (B[i] - bias) * g - dRel) s.marks += 1;
  }
  for (const [o, s] of shadeStats) {
    if (s.marks > 0.005 * s.area) failing.set(o, `lifting it would have made ${Math.round((1000 * s.marks) / s.area) / 10}% of the area look like new marks`);
  }

  // 3. Filled areas must match the paper around them (no white patches).
  const inside = new Map();
  const ringVals = new Map();
  const solid = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (result.alpha[i] === 255) solid[i] = 1;
  const ring = dilateMask(solid, w, h, 8);
  const ringInner = dilateMask(solid, w, h, 3);
  // Owner of ring pixels: the nearest fill op, found by scanning neighbours of the fill.
  for (let i = 0; i < n; i += 1) {
    const o = removeOwner[i];
    if (!o || disabled.has(o) || !FILL_TYPES.has(plan.ops[o - 1].type) || !solid[i]) continue;
    if (!inside.has(o)) inside.set(o, []);
    if (inside.get(o).length < 20000 && (i % 7 === 0)) inside.get(o).push(outL[i]);
  }
  const fillOps = [...inside.keys()];
  if (fillOps.length) {
    for (let i = 0; i < n; i += 1) {
      if (!ring[i] || ringInner[i] || protect[i] || B[i] < coreThr) continue;
      const x = i % w;
      const y = (i - x) / w;
      for (const o of fillOps) {
        const b = plan.ops[o - 1].bbox;
        if (x >= b[0] - 10 && x <= b[2] + 10 && y >= b[1] - 10 && y <= b[3] + 10) {
          if (!ringVals.has(o)) ringVals.set(o, []);
          const arr = ringVals.get(o);
          if (arr.length < 20000) arr.push(outL[i]);
          break;
        }
      }
    }
    for (const o of fillOps) {
      const a = inside.get(o);
      const b = ringVals.get(o);
      if (!a?.length || !b || b.length < 50) continue;
      const med = (v) => v.sort((p, q) => p - q)[v.length >> 1];
      const diff = Math.abs(med(a) - med(b));
      plan.ops[o - 1].patchDifference = diff;
      if (diff > Math.max(25, 5 * noiseRaw)) failing.set(o, `the cleaned area would not match the paper around it (${diff} grey levels apart)`);
    }
  }
  return failing;
}

/** Text-like marks near each edge before and after, for the report. */
function edgeTextStats(plan, result) {
  const { width: w, height: h, B, dRel, bias, protect, removeOwner } = plan;
  const stats = {};
  const depthX = Math.round(0.15 * w);
  const depthY = Math.round(0.15 * h);
  const zones = {
    top: [0, 0, w - 1, depthY - 1],
    bottom: [0, h - depthY, w - 1, h - 1],
    left: [0, 0, depthX - 1, h - 1],
    right: [w - depthX, 0, w - 1, h - 1],
  };
  for (const side of SIDE_NAMES) {
    const [x0, y0, x1, y1] = zones[side];
    let text = 0;
    let kept = 0;
    let removedMarks = 0;
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const i = y * w + x;
        if (protect[i]) {
          text += 1;
          if (result.luma[i] < (B[i] - bias) * result.gain[i] - dRel / 2) kept += 1;
        } else if (removeOwner[i] && result.alpha[i] === 255 && plan.ops[removeOwner[i] - 1].type === 'dots') removedMarks += 1;
      }
    }
    stats[side] = { textPixels: text, textKept: text ? kept / text : 1, dotPixelsRemoved: removedMarks };
  }
  return stats;
}

/** Overlay of what was found, at preview size (RGBA). */
function buildOverlay(plan, disabled, maxSide) {
  const { width: w, height: h, removeOwner, shadeOwner } = plan;
  const s = Math.min(1, maxSide / Math.max(w, h));
  const pw = Math.max(1, Math.round(w * s));
  const ph = Math.max(1, Math.round(h * s));
  const cat = new Uint8Array(pw * ph); // 1 corrected, 2 removed, 3 undone
  for (let y = 0; y < h; y += 1) {
    const py = Math.min(ph - 1, Math.floor(y * s));
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const ro = removeOwner[i];
      const so = shadeOwner[i];
      if (!ro && !so) continue;
      let c = 0;
      if (ro) c = disabled.has(ro) ? 3 : plan.ops[ro - 1].type === 'dots' ? 0 : 2;
      else if (so) c = disabled.has(so) ? 3 : 1;
      const p = py * pw + Math.min(pw - 1, Math.floor(x * s));
      if (c > cat[p]) cat[p] = c;
    }
  }
  const colours = [null, [245, 166, 35, 95], [214, 39, 40, 125], [31, 119, 180, 120]];
  const rgba = new Uint8Array(pw * ph * 4);
  for (let p = 0; p < pw * ph; p += 1) {
    const c = cat[p];
    if (!c) continue;
    const col = colours[c];
    const x = p % pw;
    const y = (p - x) / pw;
    const edge = x === 0 || y === 0 || x === pw - 1 || y === ph - 1
      || cat[p - 1] !== c || cat[p + 1] !== c || cat[p - pw] !== c || cat[p + pw] !== c;
    rgba.set([col[0], col[1], col[2], edge ? 235 : col[3]], p * 4);
  }
  const plot = (x, y, col) => {
    if (x < 0 || y < 0 || x >= pw || y >= ph) return;
    rgba.set(col, (y * pw + x) * 4);
  };
  // Rings around removed dots (they are too small to see otherwise).
  for (const [k, op] of plan.ops.entries()) {
    if (op.type !== 'dots') continue;
    const col = disabled.has(k + 1) ? [31, 119, 180, 255] : [200, 0, 160, 255];
    for (const b of op.dots) {
      const cx = ((b[0] + b[2]) / 2) * s;
      const cy = ((b[1] + b[3]) / 2) * s;
      const rad = Math.max(7, ((b[2] - b[0]) * s) / 2 + 5);
      for (let t = 0; t < 360; t += 2) {
        for (const dr of [0, 1]) plot(Math.round(cx + (rad + dr) * Math.cos((t * Math.PI) / 180)), Math.round(cy + (rad + dr) * Math.sin((t * Math.PI) / 180)), col);
      }
    }
  }
  // Dashed outlines around what was deliberately kept.
  for (const k of plan.kept) {
    const [x0, y0, x1, y1] = k.bbox.map((v) => Math.round(v * s));
    const col = [0, 150, 170, 255];
    for (let x = x0; x <= x1; x += 1) if ((x >> 2) % 2 === 0) { plot(x, y0 - 2, col); plot(x, y1 + 2, col); }
    for (let y = y0; y <= y1; y += 1) if ((y >> 2) % 2 === 0) { plot(x0 - 2, y, col); plot(x1 + 2, y, col); }
  }
  return { rgba, width: pw, height: ph };
}

function summarise(ops, disabled) {
  const done = ops.filter((op, k) => !disabled.has(k + 1));
  if (!done.length) return 'No edge cleaning was needed.';
  const parts = [];
  const byType = new Map();
  for (const op of done) {
    if (!byType.has(op.type)) byType.set(op.type, []);
    byType.get(op.type).push(op);
  }
  for (const [type, list] of byType) {
    const places = [...new Set(list.map((o) => o.place))].join(', ');
    if (type === 'dots') parts.push(`${list.reduce((s, o) => s + o.count, 0)} isolated dots removed`);
    else parts.push(`${OPERATION_LABELS[type].replace(/ (removal|correction)$/, '').toLowerCase()} ${list[0].action} (${places})`);
  }
  const text = parts.join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1) + '.';
}

/**
 * @returns {Promise<{ changed: boolean, rgb: Uint8Array, luma: Uint8Array|null, report: object, overlay: object|null }>}
 */
export async function cleanEdges({ rgb, width, height, luma: L, metrics, overlaySide = 1600 }) {
  const t0 = Date.now();
  let plan;
  if (width * height > DETECT_MAX_PIXELS) {
    const f = Math.sqrt(DETECT_MAX_PIXELS / (width * height));
    const dw = Math.max(1, Math.round(width * f));
    const dh = Math.max(1, Math.round(height * f));
    const small = await resizeGray(L, width, height, dw, dh, 'linear');
    const m = { ...metrics, strokeWidth: (metrics.strokeWidth || 3) * f };
    plan = detectEdgeArtifacts({ L: small, width: dw, height: dh, metrics: m });
    if (!plan.skipped && plan.ops.length) plan = await upscalePlan(plan, width, height);
    else {
      // Nothing to change: only the kept (uncertain) regions are reported, at full-size coordinates.
      const k = width / dw;
      plan = {
        ...plan,
        width,
        height,
        removeOwner: new Int16Array(width * height),
        shadeOwner: new Int16Array(width * height),
        kept: plan.kept.map((it) => ({ ...it, bbox: it.bbox.map((v) => Math.round(v * k)) })),
      };
    }
  } else {
    plan = detectEdgeArtifacts({ L, width, height, metrics });
  }
  const base = {
    enabled: true,
    applied: false,
    skipped: plan.skipped,
    summary: plan.skipped ?? 'No edge artefacts were found; the edges were left as they are.',
    operations: [],
    kept: plan.kept.slice(0, 40),
    keptCount: plan.kept.length,
    sides: null,
    checks: null,
    stats: plan.skipped ? null : { paperLevel: plan.P, characterHeight: plan.hChar, backgroundRadius: plan.r },
  };
  if (plan.skipped || !plan.ops.length) {
    const overlay = plan.kept.length ? buildOverlay(plan, new Set(), overlaySide) : null;
    return { changed: false, rgb, luma: null, report: { ...base, ms: Date.now() - t0 }, overlay };
  }

  const paper = paperColour(rgb, L, plan);
  // Characters (independently of how marks were classified) must never be touched.
  const charGuard = characterMask(plan);
  const disabled = new Set();
  const reasons = new Map();
  let result;
  for (let pass = 0; pass <= plan.ops.length; pass += 1) {
    result = await compose(rgb, L, plan, disabled, paper);
    const failing = validate(plan, L, result, disabled, charGuard);
    if (!failing.size) break;
    for (const [o, why] of failing) {
      disabled.add(o);
      reasons.set(o, why);
    }
    for (const o of partsOf(plan, disabled)) {
      disabled.add(o);
      reasons.set(o, 'it is part of an area that was left as it was');
    }
  }
  const activeCount = plan.ops.length - disabled.size;
  const operations = plan.ops.map((op, k) => ({
    id: k + 1,
    type: op.type,
    label: OPERATION_LABELS[op.type],
    place: op.place,
    action: disabled.has(k + 1) ? 'undone' : op.action,
    detail: disabled.has(k + 1) ? `${op.detail.replace(/:.*$/, '')}: left unchanged because ${reasons.get(k + 1)}.` : op.detail,
    area: op.area,
    count: op.count ?? null,
    bbox: op.bbox,
  }));
  const sides = edgeTextStats(plan, result);
  for (const side of SIDE_NAMES) {
    sides[side].operations = operations.filter((o) => o.action !== 'undone' && (o.place === side || o.place.split('-').includes(side))).map((o) => o.id);
  }
  const n = width * height;
  let removed = 0;
  let corrected = 0;
  let charPixelsTouched = 0;
  for (let i = 0; i < n; i += 1) {
    if (charGuard[i] && result.alpha[i]) charPixelsTouched += 1;
    if (result.alpha[i] === 255) removed += 1;
    else if (result.gain[i] > 1.01) corrected += 1;
  }
  const changed = activeCount > 0 && result.changed > 0;
  const report = {
    ...base,
    applied: changed,
    summary: changed ? summarise(plan.ops, disabled) : 'Edge artefacts were found, but cleaning them did not pass the checks, so the edges were left as they are.',
    operations,
    sides,
    checks: {
      dimensionsKept: result.rgb.length === rgb.length,
      characterPixelsTouched: charPixelsTouched,
      operationsUndone: disabled.size,
      textKeptNearEdges: Math.min(...SIDE_NAMES.map((s) => sides[s].textKept)),
    },
    stats: { ...base.stats, removedShare: removed / n, correctedShare: corrected / n, paperColour: paper.rgb },
    ms: Date.now() - t0,
  };
  const overlay = buildOverlay(plan, disabled, overlaySide);
  return changed
    ? { changed: true, rgb: result.rgb, luma: result.luma, report, overlay }
    : { changed: false, rgb, luma: null, report, overlay };
}

/**
 * Removals joined to an area that was undone: cleaning only that part would
 * leave a white patch in the middle of a border.
 */
function partsOf(plan, disabled) {
  const { width: w, height: h, removeOwner, shadeOwner } = plan;
  const undone = new Uint8Array(w * h);
  for (let i = 0; i < undone.length; i += 1) {
    if (disabled.has(removeOwner[i]) || disabled.has(shadeOwner[i])) undone[i] = 1;
  }
  const near = dilateMask(undone, w, h, 4);
  const touching = new Map();
  for (let i = 0; i < near.length; i += 1) {
    const o = removeOwner[i];
    if (near[i] && o && !disabled.has(o) && plan.ops[o - 1].type !== 'dots') touching.set(o, (touching.get(o) ?? 0) + 1);
  }
  return [...touching].filter(([, count]) => count >= 12).map(([o]) => o);
}

/** Pixels of every character-sized mark that was not classified for removal. */
function characterMask(plan) {
  const { width: w, height: h, protect } = plan;
  const comps = labelComponents(protect, w, h);
  const out = new Uint8Array(w * h);
  const hChar = plan.hChar;
  const big = new Uint8Array(comps.count + 1);
  for (let l = 1; l <= comps.count; l += 1) {
    const ch = comps.y1[l] - comps.y0[l] + 1;
    if (ch >= 0.4 * hChar && comps.area[l] >= 8) big[l] = 1;
  }
  for (let i = 0; i < out.length; i += 1) if (big[comps.labels[i]]) out[i] = 1;
  return out;
}
