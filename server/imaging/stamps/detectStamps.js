/**
 * Phase 5: find rubber stamps on a page. Detection only: nothing is changed.
 *
 * The search runs on a copy of at most WORK_SIDE px. It looks for ring and frame
 * outlines first (in all ink, and again in each ink colour on its own), then
 * asks what else speaks for or against a stamp: writing inside, ink colour,
 * tilt, position, overlap, and whether the inside is a picture. A shape alone
 * is never enough. Coordinates in the result are full-resolution pixels.
 */
import { median, resizeRgb } from '../ops.js';
import { boxBlur, closeGray, labelComponents, maxFilter, minFilter } from '../edges/morphology.js';
import { overlapShare } from './decisions.js';
import { leastSquares } from './leastSquares.js';

const WORK_SIDE = 1400;
export const HUE_TOLERANCE = 38; // degrees
const RAD = Math.PI / 180;

/** Hue angle (0–360) and strength of an ink from its absorbance in R, G, B. */
export function inkHue(r, g, b) {
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  let hue = Math.atan2(1.7320508 * (g - b), 2 * r - g - b) / RAD;
  if (hue < 0) hue += 360;
  return { hue, chroma: max - min, max };
}

export const hueGap = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** Where a point lies: below 1 inside the outline, 1 on it, above 1 outside. */
export function outlineLevel(shape, x, y) {
  const dx = x - shape.cx;
  const dy = y - shape.cy;
  const c = Math.cos(shape.angle * RAD);
  const s = Math.sin(shape.angle * RAD);
  const u = (dx * c + dy * s) / shape.a;
  const v = (-dx * s + dy * c) / shape.b;
  return shape.kind === 'box' ? Math.max(Math.abs(u), Math.abs(v)) : Math.sqrt(u * u + v * v);
}

export function outlineBox(shape, scale, width, height) {
  const c = Math.abs(Math.cos(shape.angle * RAD));
  const s = Math.abs(Math.sin(shape.angle * RAD));
  const a = shape.a * scale;
  const b = shape.b * scale;
  const ex = shape.kind === 'box' ? a * c + b * s : Math.hypot(a * c, b * s);
  const ey = shape.kind === 'box' ? a * s + b * c : Math.hypot(a * s, b * c);
  return [
    Math.max(0, Math.floor(shape.cx - ex)), Math.max(0, Math.floor(shape.cy - ey)),
    Math.min(width - 1, Math.ceil(shape.cx + ex)), Math.min(height - 1, Math.ceil(shape.cy + ey)),
  ];
}

// ---------------------------------------------------------------------------
// The small working copy: ink depth, edges, ink colours

async function workingCopy(rgb, width, height) {
  const f = Math.min(1, WORK_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * f));
  const h = Math.max(1, Math.round(height * f));
  const small = f < 1 ? await resizeRgb(rgb, width, height, w, h) : rgb;
  const n = w * h;
  const planes = [0, 1, 2].map((k) => {
    const p = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) p[i] = small[i * 3 + k];
    return p;
  });
  let colour = false;
  for (let i = 0; i < n && !colour; i += 1) colour = Math.abs(planes[0][i] - planes[1][i]) > 8 || Math.abs(planes[1][i] - planes[2][i]) > 8;
  const r = Math.max(6, Math.round(Math.max(w, h) / 110));
  const paperOf = (p) => boxBlur(closeGray(p, w, h, r), w, h, 2);
  const paper = (colour ? planes : [planes[0]]).map(paperOf);
  const depth = new Uint8Array(n);
  const ink = new Uint8Array(n);
  const hue = colour ? new Int16Array(n).fill(-1) : null; // -1: no clear colour
  for (let i = 0; i < n; i += 1) {
    if (colour) {
      const ar = Math.max(0, paper[0][i] - planes[0][i]);
      const ag = Math.max(0, paper[1][i] - planes[1][i]);
      const ab = Math.max(0, paper[2][i] - planes[2][i]);
      depth[i] = Math.max(ar, ag, ab);
      if (depth[i] >= 14) {
        const k = inkHue(ar, ag, ab);
        if (k.chroma >= 12 && k.chroma >= 0.22 * k.max) hue[i] = Math.round(k.hue) % 360;
      }
    } else depth[i] = Math.max(0, paper[0][i] - planes[0][i]);
    if (depth[i] >= 18) ink[i] = 1;
  }
  return { f, w, h, n, depth, ink, hue, colour };
}

/** Ink colours that cover a notable amount of the page: [{ hue, count }]. */
function inkColours(hue, n) {
  if (!hue) return [];
  const bins = new Float64Array(72);
  for (let i = 0; i < n; i += 1) if (hue[i] >= 0) bins[Math.floor(hue[i] / 5)] += 1;
  const around = (k) => {
    let s = 0;
    for (let d = -3; d <= 3; d += 1) s += bins[(k + d + 72) % 72];
    return s;
  };
  const out = [];
  while (out.length < 6) {
    let best = -1;
    let count = 0;
    for (let k = 0; k < 72; k += 1) {
      if (out.some((u) => hueGap(u.hue, k * 5 + 2) < 32)) continue;
      const c = around(k);
      if (c > count) {
        count = c;
        best = k;
      }
    }
    if (best < 0 || count < Math.max(250, 0.0002 * n)) break;
    out.push({ hue: best * 5 + 2, count });
  }
  return out;
}

/** The mask without its solid areas (photographs, plates): a stamp is thin lines. */
function openInk(mask, w, h) {
  const cell = 28;
  const gw = Math.ceil(w / cell);
  const cells = new Uint16Array(gw * Math.ceil(h / cell));
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) if (mask[y * w + x]) cells[Math.floor(y / cell) * gw + Math.floor(x / cell)] += 1;
  const out = Uint8Array.from(mask);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) if (cells[Math.floor(y / cell) * gw + Math.floor(x / cell)] > 0.62 * cell * cell) out[y * w + x] = 0;
  return out;
}

/** Edge direction of the ink in `mask` (grown by 1 px). */
function edgesOf(depth, mask, w, h) {
  const n = w * h;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const list = [];
  const near = maxFilter(openInk(mask, w, h), w, h, 1);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      if (!near[i]) continue;
      const a = depth[i + w + 1] - depth[i - w - 1];
      const b = depth[i - w + 1] - depth[i + w - 1];
      const dx = depth[i + 1] - depth[i - 1] + 0.5 * (a + b);
      const dy = depth[i + w] - depth[i - w] + 0.5 * (a - b);
      const m = Math.hypot(dx, dy);
      if (m < 24) continue;
      gx[i] = dx / m;
      gy[i] = dy / m;
      list.push(i);
    }
  }
  return { gx, gy, list, mask };
}

// ---------------------------------------------------------------------------
// Rings

/**
 * Share of an ellipse outline that is really drawn: edges on it that run along
 * it. Letters crossing the outline mostly point elsewhere and do not count.
 */
function ringCoverage(edges, w, h, e, tol) {
  const { gx, gy } = edges;
  const steps = Math.max(72, Math.min(240, Math.round(Math.max(e.a, e.b) * 1.6)));
  const c = Math.cos(e.angle * RAD);
  const s = Math.sin(e.angle * RAD);
  let on = 0;
  let hit = 0;
  for (let k = 0; k < steps; k += 1) {
    const t = (2 * Math.PI * k) / steps;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const px = e.cx + e.a * ct * c - e.b * st * s;
    const py = e.cy + e.a * ct * s + e.b * st * c;
    if (px < 3 || py < 3 || px > w - 4 || py > h - 4) continue;
    let nx = (ct / e.a) * c - (st / e.b) * s;
    let ny = (ct / e.a) * s + (st / e.b) * c;
    const m = Math.hypot(nx, ny);
    nx /= m;
    ny /= m;
    on += 1;
    for (let d = -tol; d <= tol; d += 1) {
      const i = Math.round(py + ny * d) * w + Math.round(px + nx * d);
      if (Math.abs(gx[i] * nx + gy[i] * ny) > 0.96) {
        hit += 1;
        break;
      }
    }
  }
  return { cover: on ? hit / on : 0, visible: on / steps };
}

const ASPECTS = [1, 1.22, 1.45, 0.8]; // height ÷ width^-1 of ovals the vote is run for

/** Likely rings: every edge votes for the centres it could belong to. */
function ringSeeds(edges, w, h) {
  const gw = Math.ceil(w / 4) + 1;
  const long = Math.max(w, h);
  const rMin = Math.max(14, 0.022 * long);
  const rMax = 0.15 * long;
  const rBins = Math.ceil((rMax - rMin) / 6) + 1;
  const seeds = [];
  const stride = Math.max(1, Math.ceil(edges.list.length / 45000));
  for (const asp of ASPECTS) {
    // Heights are stretched by `asp`, which turns a flat oval into a circle.
    const gh = Math.ceil((h * asp) / 4) + 1;
    const layerSize = gw * gh;
    const acc = new Float32Array(layerSize * rBins);
    for (let k = 0; k < edges.list.length; k += stride) {
      const i = edges.list[k];
      const x = i % w;
      const y = ((i - x) / w) * asp;
      let dx = edges.gx[i];
      let dy = edges.gy[i] / asp;
      const m = Math.hypot(dx, dy);
      dx /= m;
      dy /= m;
      for (let r = rMin; r < rMax; r += 3) {
        const layer = Math.floor((r - rMin) / 6) * layerSize;
        for (let sign = -1; sign <= 1; sign += 2) {
          const ax = (x + sign * dx * r) >> 2;
          const ay = (y + sign * dy * r) >> 2;
          if (ax >= 0 && ay >= 0 && ax < gw && ay < gh) acc[layer + ay * gw + ax] += stride / r;
        }
      }
    }
    const found = [];
    for (let l = 0; l < rBins; l += 1) {
      for (let y = 1; y < gh - 1; y += 1) {
        for (let x = 1; x < gw - 1; x += 1) {
          const i = l * layerSize + y * gw + x;
          if (acc[i] < 0.6) continue;
          found.push([acc[i] + 0.6 * (acc[i - 1] + acc[i + 1] + acc[i - gw] + acc[i + gw])
            + 0.3 * (acc[i - gw - 1] + acc[i - gw + 1] + acc[i + gw - 1] + acc[i + gw + 1]), x, y, l]);
        }
      }
    }
    found.sort((p, q) => q[0] - p[0]);
    const kept = [];
    for (const p of found) {
      if (kept.length >= 32) break;
      if (!kept.some((o) => Math.abs(o[1] - p[1]) < 5 && Math.abs(o[2] - p[2]) < 5 && Math.abs(o[3] - p[3]) < 3)) kept.push(p);
    }
    for (const [, x, y, l] of kept) {
      const r = rMin + l * 6 + 3;
      seeds.push({ cx: x * 4 + 2, cy: (y * 4 + 2) / asp, a: r, b: r / asp, angle: 0 });
    }
  }
  return seeds;
}

/**
 * Pull an ellipse onto the drawn line: from every direction look for the nearest
 * edge that runs along the outline, and fit the ellipse to those points.
 */
function snapRing(edges, w, h, seed) {
  const { gx, gy } = edges;
  let e = { ...seed };
  const steps = 120;
  for (const window of [16, 12, 9, 6, 4, 4]) {
    const c = Math.cos(e.angle * RAD);
    const s = Math.sin(e.angle * RAD);
    const rows = [];
    for (let k = 0; k < steps; k += 1) {
      const t = (2 * Math.PI * k) / steps;
      const ct = Math.cos(t);
      const st = Math.sin(t);
      const m = Math.hypot(ct / e.a, st / e.b);
      const nu = ct / e.a / m; // normal in the ellipse's own axes
      const nv = st / e.b / m;
      const nx = nu * c - nv * s;
      const ny = nu * s + nv * c;
      const px = e.cx + e.a * ct * c - e.b * st * s;
      const py = e.cy + e.a * ct * s + e.b * st * c;
      for (let d = 0; d <= 2 * window; d += 1) {
        const off = d % 2 ? (d + 1) / 2 : -d / 2;
        const x = Math.round(px + nx * off);
        const y = Math.round(py + ny * off);
        if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
        const i = y * w + x;
        if (Math.abs(gx[i] * nx + gy[i] * ny) <= 0.94) continue;
        // How the line moves when the centre, the half axes or the angle change.
        rows.push({ v: off, b: [nx, ny, nu * ct, nv * st, (nv * e.a * ct - nu * e.b * st) * RAD] });
        break;
      }
    }
    if (rows.length < 0.35 * steps) return null;
    const round = Math.abs(e.a - e.b) < 0.05 * e.a;
    const [dx, dy, da, db, dt] = leastSquares(round ? rows.map((q) => ({ v: q.v, b: q.b.slice(0, 4) })) : rows);
    e = { cx: e.cx + dx, cy: e.cy + dy, a: e.a + da, b: e.b + db, angle: e.angle + (round ? 0 : Math.max(-10, Math.min(10, dt))) };
    if (!(Math.min(e.a, e.b) > 12) || Math.max(e.a, e.b) > 1.7 * Math.min(e.a, e.b) || Math.max(e.a, e.b) > 0.17 * Math.max(w, h)) return null;
  }
  return e;
}

const MOVES = [
  [1, 0, 0, 0, 0], [-1, 0, 0, 0, 0], [0, 1, 0, 0, 0], [0, -1, 0, 0, 0], [0, 0, 1, 1, 0], [0, 0, -1, -1, 0],
  [0, 0, 1, 0, 0], [0, 0, -1, 0, 0], [0, 0, 0, 1, 0], [0, 0, 0, -1, 0], [0, 0, 0, 0, 1], [0, 0, 0, 0, -1],
  [0.5, 0, 0.5, 0, 0], [-0.5, 0, 0.5, 0, 0], [0, 0.5, 0, 0.5, 0], [0, -0.5, 0, 0.5, 0],
];

function refineRing(edges, w, h, seed) {
  let best = seed;
  let score = 0;
  for (const [step, turn, tol] of [[8, 10, 3], [4, 10, 3], [2, 5, 2], [1, 2.5, 2]]) {
    score = ringCoverage(edges, w, h, best, tol).cover;
    for (let round = 0; round < 6; round += 1) {
      const start = score;
      for (const [dx, dy, da, db, dt] of MOVES) {
        if (dt && Math.abs(best.a - best.b) < 0.05 * best.a) continue;
        const next = { cx: best.cx + dx * step, cy: best.cy + dy * step, a: best.a + da * step, b: best.b + db * step, angle: best.angle + dt * turn };
        if (Math.min(next.a, next.b) < 12 || Math.max(next.a, next.b) > 1.7 * Math.min(next.a, next.b)) continue;
        const c = ringCoverage(edges, w, h, next, tol).cover;
        if (c > score + 1e-6) {
          best = next;
          score = c;
        }
      }
      if (score === start) break;
    }
    if (score < 0.3) return null;
  }
  return { ...best, cover: score, visible: ringCoverage(edges, w, h, best, 2).visible };
}

/** Letters give small rings by chance, so small outlines must be drawn more completely. */
const needed = (r) => Math.max(0.42, 0.95 - 0.009 * Math.sqrt(r.a * r.b));
const strength = (r, w, h) => (r.cover - 0.25) * Math.sqrt((r.a * r.b) / (w * h));

/** Share of ink just outside a ring. The outermost line of a stamp has little beyond it. */
function inkBeyond({ mask }, w, h, e) {
  const c = Math.cos(e.angle * RAD);
  const s = Math.sin(e.angle * RAD);
  let on = 0;
  let hit = 0;
  for (let k = 0; k < 90; k += 1) {
    const u = e.a * Math.cos(k * 4 * RAD);
    const v = e.b * Math.sin(k * 4 * RAD);
    for (let f = 1.07; f < 1.28; f += 0.04) {
      const x = Math.round(e.cx + (u * c - v * s) * f);
      const y = Math.round(e.cy + (u * s + v * c) * f);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      on += 1;
      hit += mask[y * w + x];
    }
  }
  return on ? hit / on : 0;
}

function findRings(edges, w, h) {
  const rings = ringSeeds(edges, w, h).map((s) => refineRing(edges, w, h, s)).filter((r) => r && r.cover >= needed(r) && r.visible >= 0.4);
  // Long, well-drawn outlines first: they are the hardest to get by chance.
  rings.sort((p, q) => strength(q, w, h) - strength(p, w, h));
  // A ring found on only a part of its way round may be a wrong fit to a larger one:
  // look for a longer, better drawn outline that passes through the same place.
  for (const r of rings.slice(0, 5)) {
    if (r.cover > 0.93) continue;
    const tries = [];
    for (const ga of [0.85, 1, 1.2, 1.4, 1.65]) {
      for (const gb of [0.7, 0.85, 1, 1.2, 1.4, 1.65]) {
        for (let dx = -0.75; dx <= 0.75; dx += 0.25) {
          for (let dy = -0.5; dy <= 0.5; dy += 0.25) {
            const e = { cx: r.cx + dx * r.a, cy: r.cy + dy * r.b, a: r.a * ga, b: r.b * gb, angle: 0 };
            if (Math.max(e.a, e.b) > 1.6 * Math.min(e.a, e.b) || Math.max(e.a, e.b) > 0.16 * Math.max(w, h)) continue;
            e.cover = ringCoverage(edges, w, h, e, 3).cover;
            if (e.cover > 0.4) tries.push(e);
          }
        }
      }
    }
    tries.sort((p, q) => strength(q, w, h) - strength(p, w, h));
    for (const e of tries.slice(0, 16)) {
      const snapped = snapRing(edges, w, h, e);
      const better = snapped && refineRing(edges, w, h, snapped);
      if (better && better.visible >= 0.4 && better.cover >= Math.max(needed(better), r.cover - 0.15) && strength(better, w, h) > 0.8 * strength(r, w, h)) rings.push(better);
    }
  }
  for (const r of rings) r.rank = strength(r, w, h) * (1 - Math.min(0.6, 2 * inkBeyond(edges, w, h, r)));
  rings.sort((p, q) => q.rank - p.rank);
  // Concentric outlines belong to one stamp.
  const groups = [];
  for (const r of rings) {
    const g = groups.find((o) => Math.hypot(o[0].cx - r.cx, o[0].cy - r.cy) < 0.22 * Math.min(o[0].a, o[0].b));
    const covered = groups.some((o) => outlineLevel(o[0], r.cx, r.cy) < 1.3); // made of the letters of a found ring
    if (g) g.push(r);
    else if (covered) continue;
    else groups.push([r]);
  }
  return groups.map((g) => {
    const clearest = Math.max(...g.map((r) => r.cover));
    const outer = g.filter((r) => r.cover >= Math.max(0.42, (clearest > 0.9 ? 0.88 : 0.75) * clearest)).sort((p, q) => q.a * q.b - p.a * p.b)[0];
    // The band of an oval stamp has the same width all round, so step outwards evenly.
    const size = Math.sqrt(outer.a * outer.b);
    for (let d = 0.72 * size; d >= 0.14 * size && outer.cover > 0.6; d -= 3) {
      const wider = { ...outer, a: outer.a + d, b: outer.b + d };
      if (ringCoverage(edges, w, h, wider, 3).cover < 0.4) continue;
      const better = refineRing(edges, w, h, wider);
      if (!better || better.cover < 0.5 || Math.sqrt(better.a * better.b) < 1.12 * size || Math.hypot(better.cx - outer.cx, better.cy - outer.cy) > 0.15 * size) continue;
      return { kind: 'ring', ...better, inner: { cover: outer.cover, scale: size / Math.sqrt(better.a * better.b) } };
    }
    // A second outline well inside the first: the band of a round stamp.
    // Outer lines are often double, so of several the innermost clear one counts.
    const scan = [];
    for (let s = 0.5; s <= 0.88; s += 0.01) scan.push({ cover: ringCoverage(edges, w, h, { ...outer, a: outer.a * s, b: outer.b * s }, 2).cover, scale: s });
    const most = Math.max(...scan.map((q) => q.cover));
    let inner = scan.filter((q) => q.cover >= Math.max(0.5, 0.75 * most)).reduce((p, q) => (p && (q.scale - p.scale > 0.04 || q.cover <= p.cover) ? p : q), null) ?? { cover: 0, scale: 0 };
    for (const r of g) {
      const s = Math.sqrt((r.a * r.b) / (outer.a * outer.b));
      if (s > 0.45 && s < 0.9 && r.cover > inner.cover && !inner.scale) inner = { cover: r.cover, scale: s };
    }
    return { kind: 'ring', ...outer, inner: inner.cover >= 0.45 ? inner : null };
  }).filter((r) => r.cover >= Math.max(0.55, needed(r)) || r.inner);
}

// ---------------------------------------------------------------------------
// Frames

/** Corner points of the convex outline around the points. */
function hull(points) {
  points.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const half = (list) => {
    const out = [];
    for (const p of list) {
      while (out.length > 1) {
        const a = out[out.length - 2];
        const b = out[out.length - 1];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(points), ...half([...points].reverse())];
}

/** Share of each side (top, right, bottom, left) of a tilted box that has ink on it. */
function sideCoverage(ink, w, h, box, tol) {
  const c = Math.cos(box.angle * RAD);
  const s = Math.sin(box.angle * RAD);
  return [[false, -1], [true, 1], [false, 1], [true, -1]].map(([vertical, sign]) => {
    const len = vertical ? box.b : box.a;
    const steps = Math.max(20, Math.round(2 * len));
    let on = 0;
    let hit = 0;
    for (let k = 0; k <= steps; k += 1) {
      const t = ((2 * k) / steps - 1) * len * 0.94;
      let inside = false;
      for (let d = -tol; d <= tol; d += 1) {
        const u = vertical ? sign * box.a + d : t;
        const v = vertical ? t : sign * box.b + d;
        const x = Math.round(box.cx + u * c - v * s);
        const y = Math.round(box.cy + u * s + v * c);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        inside = true;
        if (ink[y * w + x]) {
          hit += 1;
          break;
        }
      }
      if (inside) on += 1;
    }
    return on ? hit / on : 0;
  });
}

const boxFrom = (angle, u0, u1, v0, v1) => {
  const c = Math.cos(angle * RAD);
  const s = Math.sin(angle * RAD);
  const u = (u0 + u1) / 2;
  const v = (v0 + v1) / 2;
  return { kind: 'box', angle, a: (u1 - u0) / 2, b: (v1 - v0) / 2, cx: u * c - v * s, cy: u * s + v * c };
};
const mean = (list) => list.reduce((p, q) => p + q, 0) / list.length;

/** Share of each side that is drawn along the side: like ringCoverage, for a box. */
function frameCoverage({ gx, gy }, w, h, box, tol) {
  const c = Math.cos(box.angle * RAD);
  const s = Math.sin(box.angle * RAD);
  const sides = [];
  for (const [vertical, sign] of [[false, -1], [true, 1], [false, 1], [true, -1]]) {
    const len = vertical ? box.b : box.a;
    const steps = Math.max(16, Math.min(160, Math.round(len)));
    const [nx, ny] = vertical ? [c, s] : [-s, c];
    let on = 0;
    let hit = 0;
    for (let k = 0; k <= steps; k += 1) {
      const t = ((2 * k) / steps - 1) * len * 0.94;
      const u = vertical ? sign * box.a : t;
      const v = vertical ? t : sign * box.b;
      const px = box.cx + u * c - v * s;
      const py = box.cy + u * s + v * c;
      if (px < 4 || py < 4 || px > w - 5 || py > h - 5) continue;
      on += 1;
      for (let d = -tol; d <= tol; d += 1) {
        const i = Math.round(py + ny * d) * w + Math.round(px + nx * d);
        if (Math.abs(gx[i] * nx + gy[i] * ny) > 0.96) {
          hit += 1;
          break;
        }
      }
    }
    sides.push(on ? hit / on : 0);
  }
  return { cover: mean(sides), weakest: Math.min(...sides) };
}

/** Move the sides of a box until they lie on drawn lines. */
function refineBox(edges, w, h, seed) {
  let best = seed;
  let now = frameCoverage(edges, w, h, best, 3);
  const value = (c) => c.cover + 0.5 * c.weakest;
  for (const [step, turn, tol] of [[12, 1, 3], [5, 1, 2], [2, 0.5, 2], [1, 0.5, 2]]) {
    now = frameCoverage(edges, w, h, best, tol);
    for (let round = 0; round < 8; round += 1) {
      const start = value(now);
      const cs = Math.cos(best.angle * RAD);
      const sn = Math.sin(best.angle * RAD);
      const moves = [[0, 0, 0, 0, 1], [0, 0, 0, 0, -1]];
      for (let side = 0; side < 4; side += 1) for (const d of [-2, -1, 1, 2]) moves.push([0, 1, 2, 3].map((k) => (k === side ? d : 0)).concat(0));
      for (const [l, rt, t, b, turned] of moves) {
        const du = ((l + rt) * step) / 2;
        const dv = ((t + b) * step) / 2;
        const next = { kind: 'box', angle: best.angle + turned * turn, a: best.a + ((rt - l) * step) / 2, b: best.b + ((b - t) * step) / 2, cx: best.cx + du * cs - dv * sn, cy: best.cy + du * sn + dv * cs };
        if (next.a < 0.9 * seed.a || next.b < Math.max(8, 0.8 * seed.b) || next.a > 1.6 * seed.a || next.b > 1.6 * seed.b) continue;
        const c = frameCoverage(edges, w, h, next, tol);
        if (value(c) > value(now) + 1e-6) {
          best = next;
          now = c;
        }
      }
      if (value(now) === start) break;
    }
  }
  return { ...best, ...now, visible: 1, inner: null };
}

/** Closed frames: connected ink (small breaks bridged) whose tightest tilted box is drawn all round. */
function findBoxes(mask, edges, w, h) {
  const boxes = [];
  for (const gap of [0, 2, 5]) {
    const joined = gap ? minFilter(maxFilter(mask, w, h, gap), w, h, gap) : mask;
    const c = labelComponents(joined, w, h);
    for (let l = 1; l <= c.count; l += 1) {
      const bw = c.x1[l] - c.x0[l] + 1;
      const bh = c.y1[l] - c.y0[l] + 1;
      if (bw < 0.06 * w || bh < 0.02 * h || bw > 0.62 * w || bh > 0.4 * h) continue;
      const pts = [];
      for (let y = c.y0[l]; y <= c.y1[l]; y += 1) {
        let first = -1;
        let last = -1;
        for (let x = c.x0[l]; x <= c.x1[l]; x += 1) {
          if (c.labels[y * w + x] !== l) continue;
          if (first < 0) first = x;
          last = x;
        }
        if (first >= 0) pts.push([first, y], [last, y]);
      }
      const outline = hull(pts);
      let best = null;
      for (let angle = -20; angle <= 20; angle += 0.5) {
        const cs = Math.cos(angle * RAD);
        const sn = Math.sin(angle * RAD);
        let [u0, u1, v0, v1] = [Infinity, -Infinity, Infinity, -Infinity];
        for (const [x, y] of outline) {
          const u = x * cs + y * sn;
          const v = -x * sn + y * cs;
          u0 = Math.min(u0, u);
          u1 = Math.max(u1, u);
          v0 = Math.min(v0, v);
          v1 = Math.max(v1, v);
        }
        const size = (u1 - u0) * (v1 - v0);
        if (!best || size < best.size) best = { size, box: boxFrom(angle, u0, u1, v0, v1) };
      }
      const { box } = best;
      if (box.a < 0.7 * box.b || box.b < 8 || box.a > 14 * box.b) continue;
      const sides = sideCoverage(mask, w, h, box, 3).sort((p, q) => p - q);
      if (sides[0] < 0.35 || sides[1] < 0.5 || mean(sides) < 0.62) continue;
      boxes.push(box);
    }
  }
  return boxes.map((b) => refineBox(edges, w, h, b)).filter((b) => b.cover >= 0.62 && b.weakest >= 0.35);
}

/**
 * Frames whose sides are broken into dashes: for every angle well away from the
 * page's own, long runs of ink that tolerate short gaps are collected, and two
 * of them that start and end together are taken as the top and bottom of a box.
 */
function findTiltedFrames(ink, edges, w, h, pageAngle) {
  const scored = [];
  const reach = Math.ceil(Math.hypot(w, h));
  for (let angle = -16; angle <= 16; angle += 1) {
    if (Math.abs(angle - pageAngle) < 4) continue;
    const cs = Math.cos(angle * RAD);
    const sn = Math.sin(angle * RAD);
    const lines = [];
    for (let v = -reach; v < reach; v += 2) {
      // Only the part of the line that crosses the page can meet ink: the walk starts and ends
      // there (with a margin of two steps), exactly as walking the whole line would.
      let lo = -reach;
      let hi = reach;
      const clip = (k, c, minV, maxV) => {
        // minV <= u * k + c <= maxV, with a margin for rounding
        if (Math.abs(k) < 1e-9) {
          if (c < minV - 1 || c > maxV + 1) hi = lo - 1;
          return;
        }
        const p = (minV - 1 - c) / k;
        const q = (maxV + 1 - c) / k;
        lo = Math.max(lo, Math.min(p, q) - 4);
        hi = Math.min(hi, Math.max(p, q) + 4);
      };
      clip(cs, -v * sn, 0, w - 1);
      clip(sn, v * cs, 0, h - 1);
      let start = -1;
      let last = 0;
      let count = 0;
      let u = -reach;
      if (hi >= lo) {
        if (lo > u) u += 2 * Math.ceil((lo - u) / 2);
        for (; u < reach && u <= hi; u += 2) {
          const x = Math.round(u * cs - v * sn);
          const y = Math.round(u * sn + v * cs);
          if (x >= 0 && y >= 0 && x < w && y < h && ink[y * w + x]) {
            if (start < 0) {
              start = u;
              count = 0;
            }
            last = u;
            count += 2;
          } else if (start >= 0 && u - last > 20) {
            const len = last - start + 1;
            if (len > 0.13 * w && count > 0.5 * len) lines.push([v, start, last]);
            start = -1;
          }
        }
      }
      // Beyond the page there is no ink: an open run ends at the first step more than 20 past it.
      if (start >= 0) {
        let end = u;
        if (end <= last + 20) end += 2 * Math.floor((last + 20 - end) / 2) + 2;
        if (end < reach) {
          const len = last - start + 1;
          if (len > 0.13 * w && count > 0.5 * len) lines.push([v, start, last]);
        }
      }
    }
    if (lines.length > 120) continue; // a dark drawing, not a frame
    for (const top of lines) {
      for (const bottom of lines) {
        const gap = bottom[0] - top[0];
        if (gap < 0.025 * h || gap > 0.2 * h) continue;
        const u0 = Math.min(top[1], bottom[1]);
        const u1 = Math.max(top[2], bottom[2]);
        if (Math.min(top[2], bottom[2]) - Math.max(top[1], bottom[1]) < 0.6 * (u1 - u0)) continue;
        const box = boxFrom(angle, u0, u1, top[0], bottom[0]);
        const sides = sideCoverage(ink, w, h, box, 2);
        if (Math.min(sides[0], sides[2]) < 0.55 || Math.max(sides[1], sides[3]) < 0.55 || mean(sides) < 0.5) continue;
        scored.push({ ...box, cover: mean(sides), visible: 1, inner: null, broken: true });
      }
    }
  }
  scored.sort((p, q) => q.cover * q.a * q.b - p.cover * p.a * p.b);
  return scored.slice(0, 6).map((b) => refineBox(edges, w, h, b)).filter((b) => b.cover >= 0.45).map((b) => ({ ...b, broken: b.cover < 0.7 || b.weakest < 0.4 }));
}

/** Move the outline to the outer side of its line, however thick the line is. */
function outerSide(shape, ink, w, h) {
  const size = Math.min(shape.a, shape.b);
  const steps = Math.round(4 * (shape.a + shape.b));
  const c = Math.cos(shape.angle * RAD);
  const s = Math.sin(shape.angle * RAD);
  const drawn = (d) => {
    let on = 0;
    let hit = 0;
    for (let k = 0; k < steps; k += 1) {
      const t = (2 * Math.PI * k) / steps;
      let u = Math.cos(t);
      let v = Math.sin(t);
      if (shape.kind === 'box') {
        const m = Math.max(Math.abs(u), Math.abs(v));
        u /= m;
        v /= m;
      }
      u *= shape.a + d;
      v *= shape.b + d;
      const x = Math.round(shape.cx + u * c - v * s);
      const y = Math.round(shape.cy + u * s + v * c);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      on += 1;
      if (ink[y * w + x]) hit += 1;
    }
    return on ? hit / on : 0;
  };
  let grow = 0;
  while (grow < 0.2 * size && Math.max(drawn(grow + 1), drawn(grow + 2)) > 0.45) grow += 1;
  if (!grow) return shape;
  const inner = shape.inner && { ...shape.inner, scale: (shape.inner.scale * size) / (size + grow) };
  return { ...shape, a: shape.a + grow, b: shape.b + grow, inner };
}

// ---------------------------------------------------------------------------
// Evidence

/** Angle at which the marks fall into the clearest rows: { angle, clear }. */
function rowTilt(xs, ys, from, to, height) {
  if (xs.length < 40) return { angle: 0, clear: 0 };
  let best = 0;
  let angle = 0;
  const all = [];
  for (let a = from; a <= to; a += 1) {
    const c = Math.cos(a * RAD);
    const s = Math.sin(a * RAD);
    const bins = new Float64Array(2 * height + 4);
    for (let i = 0; i < xs.length; i += 1) bins[Math.round(-xs[i] * s + ys[i] * c + height)] += 1;
    let v = 0;
    for (let k = 1; k < bins.length; k += 1) v += (bins[k] - bins[k - 1]) ** 2;
    all.push(v);
    if (v > best) {
      best = v;
      angle = a;
    }
  }
  return { angle, clear: best / (median(all) || 1) };
}

function measureShape(shape, copy, comps, page) {
  const { w, h, depth, ink, hue } = copy;
  const reach = outlineBox(shape, 1.35, w, h);
  const line = Math.max(3 / Math.min(shape.a, shape.b), 0.03);
  const innerEdge = shape.inner ? shape.inner.scale : 0;
  let core = 0;
  let [inside, insideInk, outside, outsideInk, lineInk, lineDepth, total, coloured, sin, cos] = new Array(10).fill(0);
  const seen = new Map(); // mark → pixels inside, on the outline, outside
  const xs = [];
  const ys = [];
  const hues = [];
  for (let y = reach[1]; y <= reach[3]; y += 1) {
    for (let x = reach[0]; x <= reach[2]; x += 1) {
      const i = y * w + x;
      const level = outlineLevel(shape, x, y);
      const onLine = Math.abs(level - 1) <= line || (innerEdge && Math.abs(level - innerEdge) <= line);
      const zone = onLine ? 1 : level < 1 ? 0 : 2;
      const beside = zone === 2 && level < 1.2;
      if (zone === 0) inside += 1;
      if (beside) outside += 1;
      const middle = shape.kind === 'box' ? level < 0.93 : level < (innerEdge ? innerEdge - line : 0.7);
      if (middle) core += 1;
      if (!ink[i]) continue;
      if (zone === 0) insideInk += 1;
      if (beside) outsideInk += 1;
      if (zone === 1 || (innerEdge && level > innerEdge && level < 1)) {
        total += 1;
        if (hue && hue[i] >= 0) {
          coloured += 1;
          cos += Math.cos(hue[i] * RAD);
          sin += Math.sin(hue[i] * RAD);
        }
      }
      if (zone === 1) {
        lineInk += 1;
        lineDepth += depth[i];
      }
      if (middle) {
        xs.push(x - shape.cx);
        ys.push(y - shape.cy);
        hues.push(hue ? hue[i] : -1);
      }
      const l = comps.labels[i];
      const t = seen.get(l) ?? [0, 0, 0];
      t[zone] += 1;
      seen.set(l, t);
    }
  }
  // Letters are small marks that lie wholly inside; a picture is one big mass.
  const size = Math.min(shape.a, shape.b);
  let [letters, band, biggest, crossing] = [0, 0, 0, 0];
  for (const [l, [inner, on, out]] of seen) {
    const bw = comps.x1[l] - comps.x0[l] + 1;
    const bh = comps.y1[l] - comps.y0[l] + 1;
    if (!out && on < 0.35 * (inner + on)) {
      biggest = Math.max(biggest, inner);
      if (bh >= 4 && Math.max(bw, bh) >= 5 && bh < 0.75 * size && bw < 1.6 * size) {
        letters += 1;
        if (innerEdge && outlineLevel(shape, (comps.x0[l] + comps.x1[l]) / 2, (comps.y0[l] + comps.y1[l]) / 2) > innerEdge) band += 1;
      }
    } else if (out > 12 && inner + on > 12) crossing += 1;
  }
  let own = null;
  if (coloured >= 0.45 * total && Math.hypot(sin, cos) > 0.8 * coloured && coloured) {
    own = Math.atan2(sin, cos) / RAD;
    if (own < 0) own += 360;
  }
  // The direction of the stamp's own writing: text of the page under it must not count.
  const mine = own === null ? [] : [...hues.keys()].filter((k) => hues[k] >= 0 && hueGap(hues[k], own) <= HUE_TOLERANCE);
  const some = mine.length > 0.2 * xs.length && mine.length > 100;
  const tilt = rowTilt(some ? mine.map((k) => xs[k]) : xs, some ? mine.map((k) => ys[k]) : ys, -24, 24, Math.ceil(1.6 * Math.max(shape.a, shape.b)));
  return {
    fill: core ? xs.length / core : 0, // of the middle, without the band of a round stamp
    around: outside ? outsideInk / outside : 0,
    depth: lineInk ? lineDepth / lineInk : 0,
    letters,
    band,
    picture: insideInk ? biggest / insideInk : 0,
    crossing,
    tilt: tilt.clear > 1.5 ? tilt.angle - page.angle : null,
    clear: tilt.clear,
    hue: own,
  };
}

/** Weigh the evidence. Returns { confidence, score, reasons, doubts, colourDiffers }. */
function judge(shape, e, page, { w, h }) {
  const reasons = [];
  const doubts = [];
  let score = 0;
  const point = (value, why) => {
    score += value;
    reasons.push(why);
  };
  const round = shape.kind === 'ring';
  const colourDiffers = e.hue !== null && page.hueShare(e.hue) < 0.3;
  const writing = e.letters >= 5;
  const isPicture = e.picture > 0.5 || e.fill > 0.42;
  const tilt = e.tilt !== null ? Math.abs(e.tilt) : 0;
  const frameTilt = round ? 0 : Math.abs(shape.angle - page.angle);
  const tilted = tilt >= 4 || frameTilt >= 2.5;
  const box = outlineBox(shape, 1, w, h);
  const centred = Math.abs(shape.cx - page.centre) < 0.05 * w;
  const share = ((box[2] - box[0]) * (box[3] - box[1])) / (w * h);

  if (round && shape.inner) {
    point(1, 'two outlines, one inside the other');
    if (e.band >= 5) point(1, 'writing runs around its edge');
  } else reasons.push(round ? 'it has a round outline' : 'it has a closed frame');
  if (writing) point(1, 'there is writing inside');
  if (colourDiffers) point(3, 'its ink has a different colour from the printed text');
  if (tilted) point(2, `it is turned about ${Math.round(tilt >= 4 ? tilt : frameTilt)}° against the page`);
  if (e.crossing && !isPicture) point(1, 'it lies over other print');
  if (shape.visible < 0.97) point(1, 'it is cut off by the page edge');
  if (round && !centred) point(1, 'it stands outside the layout of the page');

  // What speaks for original print keeps the mark, whatever else was found.
  let cap = 'high';
  const limit = (to, why) => {
    doubts.push(why);
    if (to === 'low' || cap === 'high') cap = to;
  };
  if (isPicture) limit('low', 'the inside is a picture, as in a printed emblem');
  if (!colourDiffers && e.around > 0.2) limit(round && shape.inner && writing && tilted && e.around < 0.32 ? 'medium' : 'low', 'it is part of a larger drawing or table');
  if (colourDiffers && e.around > 0.4) limit('low', 'it is surrounded by the same colour, as in a picture');
  if (share > 0.2) limit('low', 'it is as large as a printed panel');
  if (!round && !colourDiffers && !tilted) limit('low', 'it is straight with the page, like a printed box');
  if (round && !colourDiffers && centred) limit(shape.inner && e.band >= 3 ? 'medium' : 'low', 'it is centred on the page, like a printed emblem');
  if (round && !colourDiffers && !tilted && !(shape.inner && e.band >= 3)) limit('low', 'it is a single plain outline, like a drawing');
  if (!writing) limit(colourDiffers && e.letters >= 4 ? 'medium' : 'low', 'little or no writing was found inside, so it may be a drawing or a symbol');
  if (!colourDiffers && !tilted && !(e.crossing && shape.inner)) limit('medium', 'its ink and direction match the printed text');
  if (shape.broken && !(tilt >= 4 && Math.abs(shape.angle - page.angle - e.tilt) <= 3)) limit('low', 'its frame and its writing do not run the same way');
  if (colourDiffers && e.crossing < 3 && tilt < 2 && frameTilt < 2) limit('medium', 'it is straight with the page, like a logo printed in colour');
  if (shape.cover < 0.6 || shape.broken) limit('medium', 'the impression is faint or broken');
  if (!page.hasText && !colourDiffers) limit('medium', 'there is no other text on the page to compare it with');
  // In one ink a page number cannot be told from the numbers of the stamp itself.
  if (!colourDiffers && round && (shape.cy < 0.12 * h || shape.cy > 0.9 * h)) limit('medium', 'it stands where a page number may be, in the same ink');

  let confidence = score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low';
  if (cap === 'low' || (cap === 'medium' && confidence === 'high')) confidence = cap;
  return { confidence, score, reasons, doubts, colourDiffers };
}

/** The page's own text: direction, middle of the layout, colour. `skip`: boxes left out. */
function measurePage({ w, h, n, ink, hue }, comps, skip) {
  const xs = [];
  const ys = [];
  const hues = new Uint32Array(360);
  let total = 0;
  const letter = new Uint8Array(comps.count + 1);
  const used = new Set();
  for (let l = 1; l <= comps.count; l += 1) {
    const bh = comps.y1[l] - comps.y0[l] + 1;
    if (bh >= 5 && bh < 0.05 * h && comps.x1[l] - comps.x0[l] < 0.2 * w) letter[l] = 1;
  }
  for (let y = 0; y < h; y += 1) {
    const rows = skip.filter((b) => y >= b[1] && y <= b[3]);
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!ink[i] || !letter[comps.labels[i]] || rows.some((b) => x >= b[0] && x <= b[2])) continue;
      total += 1;
      used.add(comps.labels[i]);
      if (hue && hue[i] >= 0) hues[hue[i]] += 1;
      if (total % 2) {
        xs.push(x - w / 2);
        ys.push(y - h / 2);
      }
    }
  }
  const hasText = total > 0.003 * n && used.size >= 25;
  const sorted = Float32Array.from(xs).sort();
  const at = (p) => (sorted.length ? sorted[Math.round(p * (sorted.length - 1))] : 0);
  const tilt = rowTilt(xs, ys, -7, 7, Math.ceil(Math.hypot(w, h) / 2));
  return {
    hasText,
    angle: hasText && tilt.clear > 1.15 ? tilt.angle : 0,
    centre: hasText ? w / 2 + (at(0.02) + at(0.98)) / 2 : w / 2,
    /** Share of the page's own text that is written in this colour. */
    hueShare(k) {
      let same = 0;
      for (let q = 0; q < 360; q += 1) if (hueGap(q, k) < 26) same += hues[q];
      return total ? same / total : 0;
    },
  };
}

// ---------------------------------------------------------------------------

/**
 * @param {object} p  rgb: the page in colour (edges already cleaned), width, height
 * @returns {Promise<{ stamps: object[], page: object }>}
 *   stamps: [{ kind: 'ring'|'oval'|'box', shape, bbox, confidence, score, reasons, doubts, hue, … }]
 */
export async function detectStamps({ rgb, width, height }) {
  const copy = await workingCopy(rgb, width, height);
  const { w, h, n, ink, hue, depth, f } = copy;
  const comps = labelComponents(ink, w, h);

  const all = edgesOf(depth, ink, w, h);
  const found = [...findRings(all, w, h), ...findBoxes(ink, all, w, h)];
  for (const c of inkColours(hue, n)) {
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) if (hue[i] >= 0 && hueGap(hue[i], c.hue) < HUE_TOLERANCE) mask[i] = 1;
    const edges = edgesOf(depth, mask, w, h);
    found.push(...findRings(edges, w, h), ...findBoxes(mask, edges, w, h));
  }
  const skip = found.map((s) => outlineBox(s, 1.05, w, h)).filter((b) => (b[2] - b[0]) * (b[3] - b[1]) < 0.2 * n);
  const page = measurePage(copy, comps, skip);
  if (page.hasText) found.push(...findTiltedFrames(ink, all, w, h, page.angle));

  const rank = { high: 3, medium: 2, low: 1 };
  const judged = found.map((outline) => {
    const shape = outerSide(outline, ink, w, h);
    const evidence = measureShape(shape, copy, comps, page);
    return { shape, evidence, ...judge(shape, evidence, page, copy), box: outlineBox(shape, 1, w, h) };
  });
  const weight = ({ shape }) => shape.cover * shape.a * shape.b;
  // The larger of two overlapping shapes is the stamp, the smaller one a part of it.
  judged.sort((p, q) => Math.min(rank[q.confidence], 2) - Math.min(rank[p.confidence], 2) || weight(q) - weight(p));
  const kept = [];
  for (const j of judged) if (!kept.some((k) => overlapShare(k.box, j.box) > 0.4)) kept.push(j);

  const stamps = kept
    // A lone shape with nothing else for it is a letter, a drawing or a table.
    .filter((j) => j.confidence !== 'low' || (j.shape.cover >= 0.7 && j.evidence.letters >= 5 && (j.shape.kind === 'ring' || (j.score >= 2 && j.evidence.picture < 0.5))))
    .slice(0, 12)
    .map(({ shape: s, evidence, confidence, score, reasons, doubts, colourDiffers }) => {
      const shape = { kind: s.kind, cx: s.cx / f, cy: s.cy / f, a: s.a / f, b: s.b / f, angle: s.angle, inner: s.inner?.scale ?? null };
      return {
        kind: s.kind === 'box' ? 'box' : Math.max(s.a, s.b) > 1.12 * Math.min(s.a, s.b) ? 'oval' : 'ring',
        shape,
        bbox: outlineBox(shape, 1.03, width, height),
        confidence,
        score,
        reasons,
        doubts,
        colourDiffers,
        hue: evidence.hue,
        faded: evidence.depth < 70,
        cover: Math.round(s.cover * 100) / 100,
        evidence,
      };
    });
  return { stamps, page: { angle: page.angle, hasText: page.hasText, colour: copy.colour } };
}
