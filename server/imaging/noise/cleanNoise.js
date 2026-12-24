import { clamp } from '../ops.js';
import { labelComponents } from '../edges/morphology.js';
import { evaluateOutput, prepareReference, readability } from '../enhance/qualityGuard.js';
import { NOISE_TYPES, detectNoise } from './detectNoise.js';

const COLOURS = {
  'isolated-dot': [220, 38, 38],
  blot: [190, 18, 60],
  'edge-mark': [146, 64, 14],
  'between-lines': [234, 88, 12],
  'fine-speck': [219, 39, 119],
  scratch: [124, 58, 237],
  'white-spot': [8, 145, 178],
  kept: [22, 163, 74],
};
const METHODS = {
  off: 'Not used',
  none: 'No noise removal needed',
  selective: 'Selective mark removal',
  conservative: 'Conservative mark removal',
  grain: 'Background grain reduction',
  combined: 'Mark removal and background grain reduction',
  reverted: 'Reverted to the enhanced page',
};

/** What a cleaned page must satisfy, compared with the enhanced page it came from. */
export const NOISE_LIMITS = Object.freeze({
  minTextPreserved: 0.995,
  maxStrokeChange: 0.02,
  minReadabilityRatio: 0.995,
  maxNewArtefacts: 0.002,
  maxLocalLoss: 0.12, // removed ink ÷ text ink in one neighbourhood
});

const plural = (n, one) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
const sentence = (parts) => {
  const s = parts.filter(Boolean).join('; ');
  return s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}.` : '';
};

function makeReport(method, reason, summary, extra) {
  return {
    enabled: true,
    applied: false,
    reverted: false,
    method: { id: method, label: METHODS[method], reason },
    summary,
    operations: [],
    removedCount: 0,
    removed: [], // the first removed marks, largest first: { type, bbox }
    kept: [],
    keptCount: 0,
    checks: null,
    stats: null,
    ms: 0,
    ...extra,
  };
}

export const noiseOff = (summary) => makeReport('off', summary, summary, { enabled: false });

/** Write the cleaned page for the operations that are still active. */
function compose(plan, disabled, undone) {
  const { width: w, height: h, img, bg, comps, textMask, dist, faint, removeLabel } = plan;
  const { labels, area } = comps;
  const n = w * h;
  const out = new Uint8Array(img);
  const background = plan.background && !disabled.has('background');

  if (background) {
    // Even out the paper with a smooth gain (ink keeps its contrast to the paper) and
    // fade grain to white, fully only where no text, mark or faint structure is near.
    const cut = clamp((plan.mode.conservative ? 2.2 : 3) * plan.paper.grain, 4, 40);
    const near = Math.max(4.5, plan.stroke);
    for (let i = 0; i < n; i += 1) {
      const depth = 255 - Math.min(255, (img[i] * 255) / Math.max(1, bg[i]));
      const l = labels[i];
      const isMark = l && !removeLabel[l] && area[l] >= 4;
      const lift = textMask[i] || isMark || faint[i] ? 0 : clamp((dist[i] - near) / 9, 0, 1);
      const lifted = depth <= cut ? 0 : depth >= 2 * cut ? depth : 2 * (depth - cut);
      out[i] = 255 - (depth + (lifted - depth) * lift) + 0.5;
    }
  }

  // A mark and its soft rim become paper. The rim never reaches into text.
  // The paper level is that of the mark's own surroundings, so a mark in a grey area (for
  // example show-through from the other side) does not leave a white patch.
  const removed = new Uint8Array(n);
  let level = null;
  const erase = (i) => {
    const paper = Math.min(background ? 255 : bg[i], level ?? 255);
    if (out[i] < paper) out[i] = paper;
  };
  const surroundings = ([ax, ay, bx, by]) => {
    const values = [];
    for (let y = Math.max(0, ay - 6); y <= Math.min(h - 1, by + 6); y += 1) {
      for (let x = Math.max(0, ax - 6); x <= Math.min(w - 1, bx + 6); x += 1) {
        if (y >= ay - 3 && y <= by + 3 && x >= ax - 3 && x <= bx + 3) continue;
        const i = y * w + x;
        if (!labels[i] && !textMask[i]) values.push(out[i]);
      }
    }
    return values.length >= 8 ? values.sort((a, b) => a - b)[values.length >> 1] : null;
  };
  for (const m of plan.marks) {
    if (disabled.has(m.type) || undone.has(m.l)) continue;
    const [ax, ay, bx, by] = m.bbox;
    level = surroundings(m.bbox);
    for (let y = ay; y <= by; y += 1) {
      for (let x = ax; x <= bx; x += 1) {
        const i = y * w + x;
        if (labels[i] !== m.l) continue;
        removed[i] = 1;
        erase(i);
        for (let yy = Math.max(0, y - 2); yy <= Math.min(h - 1, y + 2); yy += 1) {
          for (let xx = Math.max(0, x - 2); xx <= Math.min(w - 1, x + 2); xx += 1) {
            const j = yy * w + xx;
            if (!labels[j] && dist[j] >= 6) erase(j);
          }
        }
      }
    }
  }

  // White spots take the ink level around them.
  if (!disabled.has('white-spot')) {
    for (const { bbox: [ax, ay, bx, by] } of plan.spots) {
      const ring = [];
      for (let y = ay - 3; y <= by + 3; y += 1) {
        for (let x = ax - 3; x <= bx + 3; x += 1) if (y < ay - 1 || y > by + 1 || x < ax - 1 || x > bx + 1) ring.push(out[y * w + x]);
      }
      const ink = ring.sort((a, b) => a - b)[ring.length >> 1];
      for (let y = ay - 1; y <= by + 1; y += 1) {
        for (let x = ax - 1; x <= bx + 1; x += 1) if (out[y * w + x] > ink) out[y * w + x] = ink;
      }
    }
  }
  return { out, removed, background };
}

/**
 * Dots beside letters (pulli, punctuation, diacritics), found again with a
 * different rule from the detector: half-depth threshold, any small mark
 * within 0.4 letter heights of a letter-sized one, or standing up to one
 * letter height above it (the pulli of ட்). Every one must survive.
 */
function findLetterDots({ width: w, height: h, img, bg, inkDepth, hChar, stroke, refDot, textMask, comps, removeLabel }) {
  const half = new Uint8Array(w * h);
  for (let i = 0; i < half.length; i += 1) if (bg[i] - img[i] > 0.45 * inkDepth) half[i] = 1;
  const c = labelComponents(half, w, h);
  const isLetter = (l) => l > 0 && letter[l] === 1;
  const letter = new Uint8Array(c.count + 1);
  for (let l = 1; l <= c.count; l += 1) if (Math.max(c.x1[l] - c.x0[l], c.y1[l] - c.y0[l]) + 1 > 0.55 * hChar) letter[l] = 1;
  for (let i = 0; i < half.length; i += 1) if (textMask[i] && half[i]) letter[c.labels[i]] = 1; // small print
  // A smear or spot being removed as noise is not a letter that a dot beside it belongs to.
  if (comps && removeLabel) {
    const stays = new Uint8Array(c.count + 1);
    for (let i = 0; i < half.length; i += 1) if (half[i] && !removeLabel[comps.labels[i]]) stays[c.labels[i]] = 1;
    for (let l = 1; l <= c.count; l += 1) if (!stays[l]) letter[l] = 0;
  }
  const minArea = Math.max(4, 0.35 * refDot, 0.3 * stroke * stroke);
  const reach = Math.round(0.4 * hChar);
  const dots = [];
  for (let l = 1; l <= c.count; l += 1) {
    if (isLetter(l) || c.area[l] < minArea) continue;
    let beside = false;
    for (let y = Math.max(0, c.y0[l] - reach); y <= Math.min(h - 1, c.y1[l] + Math.round(hChar)) && !beside; y += 1) {
      for (let x = Math.max(0, c.x0[l] - reach); x <= Math.min(w - 1, c.x1[l] + reach) && !beside; x += 1) beside = isLetter(c.labels[y * w + x]);
    }
    if (!beside) continue;
    const pixels = [];
    for (let y = c.y0[l]; y <= c.y1[l]; y += 1) for (let x = c.x0[l]; x <= c.x1[l]; x += 1) if (c.labels[y * w + x] === l) pixels.push(y * w + x);
    dots.push(pixels);
  }
  return dots;
}

/** Marks in neighbourhoods where the ink to remove is a notable share of the writing. */
function localLoss(plan) {
  const { width: w, height: h, textMask, hChar, stroke } = plan;
  const cell = Math.max(40, Math.round(4 * hChar));
  const gw = Math.ceil(w / cell);
  const text = new Float64Array(gw * Math.ceil(h / cell));
  const gone = new Float64Array(text.length);
  for (let y = 0; y < h; y += 1) {
    const row = Math.floor(y / cell) * gw;
    for (let x = 0; x < w; x += 1) if (textMask[y * w + x]) text[row + Math.floor(x / cell)] += 1;
  }
  const at = (m) => Math.floor(m.bbox[1] / cell) * gw + Math.floor(m.bbox[0] / cell);
  const judged = plan.marks.filter((m) => m.type === 'fine-speck' || m.type === 'between-lines');
  for (const m of judged) gone[at(m)] += m.area;
  return judged.filter((m) => text[at(m)] > 0.5 * hChar * stroke && gone[at(m)] > NOISE_LIMITS.maxLocalLoss * text[at(m)]);
}

/** Compare a cleaned page with the enhanced page and with the original. */
function validate(plan, result, refs) {
  const { img, bg, textMask, inkDepth } = plan;
  const { out, removed, background } = result;
  const { ref, letterDots, pageRef, pageEvaluation } = refs;
  // Ink spots and edge debris were judged as whole marks against the writing around
  // them, and may be as large as letters: their pixels are not "text made lighter".
  // Every other removal is checked as before (a letter taken for a scratch lightens text).
  const labels = plan.comps.labels;
  const judged = new Uint8Array(plan.comps.count + 1);
  for (const m of plan.marks) if (m.type === 'blot' || m.type === 'edge-mark') judged[m.l] = 1;
  // The marks that were removed counted as ink before; leave them out of the comparison.
  const inkMid = new Uint8Array(ref.inkMid);
  let inkCount = ref.inkCount;
  let otherInk = 0; // removed ink of the other kinds
  let lightened = 0;
  const kept = Uint8Array.from(img);
  for (let i = 0; i < removed.length; i += 1) {
    const spot = removed[i] && judged[labels[i]];
    if (removed[i] && inkMid[i]) {
      inkMid[i] = 0;
      inkCount -= 1;
      if (!spot) otherInk += 1;
    }
    // "Before" has the spots and debris already taken out the same way, so that the
    // checks measure what happened to everything else, whatever the size of the spots.
    if (spot) kept[i] = out[i];
    else if (!background && textMask[i] && out[i] > img[i]) lightened += 1;
  }
  const after = evaluateOutput({ ...ref, inkMid, inkCount, faintCount: 0 }, out);
  const before = evaluateOutput({ ...ref, inkMid, inkCount, faintCount: 0 }, kept);
  const paper = (i) => (background ? 255 : bg[i]);
  let dotsKept = 0;
  const lostMarks = new Set(); // marks whose removal took away a dot beside a letter
  for (const dot of letterDots) {
    let still = 0;
    // A removed pixel never counts as kept, even where it was filled with a grey surrounding.
    for (const i of dot) if (!removed[i] && paper(i) - out[i] > 0.4 * inkDepth) still += 1;
    if (still >= 0.9 * dot.length) dotsKept += 1;
    else for (const i of dot) if (removed[i]) lostMarks.add(plan.comps.labels[i]);
  }
  // Same guard as Phase 2 against the original. The marks being removed (dots, blots,
  // edge debris) are noise, not text or faint detail, so they are left out of the
  // original's text and faint masks and of its "before" readability.
  let original = null;
  if (pageRef?.hasInk) {
    const inkMid = Uint8Array.from(pageRef.inkMid);
    const faint = Uint8Array.from(pageRef.faint);
    let { inkCount, faintCount } = pageRef;
    let touched = false;
    for (let i = 0; i < faint.length; i += 1) {
      if (!removed[i]) continue;
      if (inkMid[i]) {
        inkMid[i] = 0;
        inkCount -= 1;
        touched = true;
      }
      if (faint[i]) {
        faint[i] = 0;
        faintCount -= 1;
      }
    }
    if (inkCount > 0) {
      const before = touched && pageRef.gray ? readability(pageRef.gray, inkMid, pageRef.paperClear) : pageRef.before;
      original = evaluateOutput({ ...pageRef, inkMid, inkCount, faint, faintCount, before }, out);
    }
  }
  const checks = {
    dimensionsKept: out.length === img.length,
    textPreserved: before.recall ? Math.min(1, after.recall / before.recall) : 1,
    strokeWeightChange: after.growth - (before.growth - (ref.inkCount ? otherInk / ref.inkCount : 0)),
    dotsBesideLetters: letterDots.length,
    dotsKept,
    textPixelsLightened: lightened,
    newArtefacts: Math.max(0, after.speckle - before.speckle),
    readabilityRatio: before.after ? after.after / before.after : 1,
    originalTextPreserved: original?.recall ?? null,
    originalFaintKept: original?.faintKept ?? null,
  };
  const L = NOISE_LIMITS;
  const problems = [];
  if (!checks.dimensionsKept) problems.push('the page size changed');
  if (checks.textPreserved < L.minTextPreserved) problems.push('text would be lost');
  if (checks.strokeWeightChange > L.maxStrokeChange) problems.push('strokes would become bolder');
  if (checks.strokeWeightChange < -L.maxStrokeChange) problems.push('strokes would become thinner');
  if (dotsKept < letterDots.length) problems.push(`${plural(letterDots.length - dotsKept, 'dot')} beside letters would be lost`);
  if (lightened) problems.push('text pixels would be lightened');
  if (checks.newArtefacts > L.maxNewArtefacts) problems.push('new artefacts would appear');
  if (checks.readabilityRatio < L.minReadabilityRatio) problems.push('readability would drop');
  if (original && pageEvaluation?.pass && !original.pass) problems.push(`compared with the original page, ${original.reasons[0]}`);
  return { checks, problems, lostMarks, original };
}

function buildOverlay(plan, left, side) {
  const f = Math.min(1, side / Math.max(plan.width, plan.height));
  const w = Math.max(1, Math.round(plan.width * f));
  const h = Math.max(1, Math.round(plan.height * f));
  const rgba = new Uint8Array(w * h * 4);
  const box = (b, colour, pad) => {
    const x0 = Math.max(0, Math.round(b[0] * f) - pad);
    const y0 = Math.max(0, Math.round(b[1] * f) - pad);
    const x1 = Math.min(w - 1, Math.round(b[2] * f) + pad);
    const y1 = Math.min(h - 1, Math.round(b[3] * f) + pad);
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const rim = x === x0 || x === x1 || y === y0 || y === y1;
        const o = (y * w + x) * 4;
        if (!rim && rgba[o + 3] > 90) continue;
        rgba.set(colour, o);
        rgba[o + 3] = rim ? 235 : 50;
      }
    }
  };
  for (const k of plan.kept) box(k.bbox, COLOURS.kept, 2);
  for (const m of plan.marks) box(m.bbox, left(m) ? COLOURS.kept : COLOURS[m.type], 3);
  for (const s of plan.spots) box(s.bbox, left({ type: 'white-spot' }) ? COLOURS.kept : COLOURS['white-spot'], 3);
  return { rgba, width: w, height: h };
}

/**
 * Remove noise from the enhanced page: detect → clean → validate → undo what
 * fails. If the page still fails, it is returned exactly as it came in.
 *
 * @param {object} p  img, width, height, flags; pageRef: Phase 2 reference of the
 *                    page, pageEvaluation: how the enhanced page scored against it;
 *                    plan: a detection result to use instead of detecting (tests)
 * @returns {Promise<{ changed: boolean, img: Uint8Array, report: object, overlay: object|null, evaluation?: object }>}
 *          evaluation: how the cleaned page compares with the original (Phase 2 guard)
 */
export async function cleanNoise({ img, width, height, flags = {}, pageRef = null, pageEvaluation = null, overlaySide = 1600, plan: given = null }) {
  const t0 = Date.now();
  const plan = given ?? (await detectNoise({ img, width, height, flags }));
  const common = () => ({
    kept: plan.kept.slice(0, 40).map(({ reason, bbox }) => ({ reason, bbox })),
    keptCount: plan.kept.length,
    stats: {
      paperLevel: plan.paper.level,
      grain: Math.round(plan.paper.grain * 10) / 10,
      unevenness: plan.paper.unevenness,
      characterHeight: plan.hChar ?? null,
      strokeWidth: plan.stroke ?? null,
      dotArea: plan.refDot ? Math.round(plan.refDot) : null,
      marksExamined: plan.smallCount ?? 0,
    },
    ms: Date.now() - t0,
  });
  if (plan.blank) {
    return { changed: false, img, overlay: null, report: makeReport('none', 'The page has no ordinary paper and writing to compare marks with, so nothing is judged to be noise.', 'No writing on paper was found; the page was left as it is.', common()) };
  }
  if (!plan.marks.length && !plan.spots.length && !plan.background) {
    return {
      changed: false,
      img,
      overlay: plan.kept.length ? buildOverlay(plan, () => true, overlaySide) : null,
      report: makeReport('none', 'The paper is clean and no mark can be called noise with confidence.', 'No noise was found; the page was left as it is.', common()),
    };
  }

  const ref = await prepareReference({ gray: img, width, height, background: plan.bg, delta: Math.max(12, Math.round(plan.threshold)) });
  const refs = { ref, letterDots: findLetterDots(plan), pageRef, pageEvaluation };
  const undone = new Set(localLoss(plan).map((m) => m.l));
  const disabled = new Set();
  const why = new Map();
  // Undo in order of risk: the page-wide change first, then marks near text, then the rest.
  const ladder = [['background'], ['fine-speck', 'white-spot'], ['between-lines', 'scratch', 'isolated-dot', 'blot', 'edge-mark']];
  let result;
  let verdict;
  for (;;) {
    result = compose(plan, disabled, undone);
    verdict = validate(plan, result, refs);
    if (!verdict.problems.length) break;
    // A dot beside a letter was taken: put exactly those marks back and check again.
    if (verdict.lostMarks.size) {
      for (const l of verdict.lostMarks) undone.add(l);
      continue;
    }
    let step;
    do step = ladder.shift(); while (step && !step.some((t) => !disabled.has(t) && (t === 'background' ? plan.background : t === 'white-spot' ? plan.spots.length : plan.marks.some((m) => m.type === t))));
    if (!step) break;
    for (const t of step) {
      disabled.add(t);
      why.set(t, verdict.problems[0]);
    }
  }

  const left = (m) => disabled.has(m.type) || undone.has(m.l);
  const operations = [];
  let removedCount = 0;
  for (const [type, label] of Object.entries(NOISE_TYPES)) {
    const undoneBecause = `Left as before because ${why.get(type) ?? 'they may belong to the writing'}.`;
    if (type === 'background') {
      if (plan.background) {
        operations.push({ type, label, found: null, count: null, action: result.background ? 'reduced' : 'undone', detail: result.background ? 'Paper evened out; grain faded to white away from the text.' : undoneBecause });
      }
      continue;
    }
    const found = type === 'white-spot' ? plan.spots.map(() => ({ type })) : plan.marks.filter((m) => m.type === type);
    if (!found.length) continue;
    const count = found.filter((m) => !left(m)).length;
    removedCount += count;
    const verb = type === 'white-spot' ? 'filled' : 'removed';
    operations.push({
      type,
      label,
      found: found.length,
      count,
      action: count ? 'removed' : 'undone',
      detail: count ? sentence([`${plural(count, 'mark')} ${verb}`, count < found.length && `${found.length - count} left because they may belong to the writing`]) : undoneBecause,
    });
  }
  const overlay = buildOverlay(plan, left, overlaySide);
  const extra = { ...common(), operations, checks: verdict.checks };
  if (verdict.problems.length || (!removedCount && !result.background)) {
    return {
      changed: false,
      img,
      overlay,
      report: makeReport('reverted', `The cleaned page did not pass the checks: ${why.values().next().value ?? 'the marks may be writing'}.`, 'Noise was found but could not be removed safely, so the enhanced page was kept.', { ...extra, reverted: true }),
    };
  }

  const { conservative, lowRes, faded, dense } = plan.mode;
  const method = result.background ? (removedCount ? 'combined' : 'grain') : conservative ? 'conservative' : 'selective';
  const care = [faded && 'the text is faint', lowRes && 'the resolution is low', dense && 'the text is small and dense'].filter(Boolean).join(' and ');
  const reason = sentence([
    result.background && (plan.paper.grain >= 3 ? 'the paper shows visible grain' : plan.paper.unevenness >= 6 ? 'the paper is unevenly toned' : 'the paper is grey'),
    removedCount && 'stray marks lie away from the letters',
    care && `extra care was taken because ${care}`,
  ]);
  const summary = sentence([
    removedCount && `${plural(removedCount, 'mark')} removed`,
    result.background && 'background grain and patches reduced',
    plan.kept.length && `${plural(plan.kept.length, 'uncertain mark')} left in place`,
  ]);
  const removed = [...plan.marks, ...plan.spots.map((m) => ({ ...m, type: 'white-spot' }))]
    .filter((m) => !left(m))
    .sort((a, b) => b.area - a.area)
    .slice(0, 60)
    .map(({ type, bbox }) => ({ type, bbox }));
  return { changed: true, img: result.out, overlay, evaluation: verdict.original, report: makeReport(method, reason, summary, { ...extra, applied: true, removedCount, removed }) };
}
