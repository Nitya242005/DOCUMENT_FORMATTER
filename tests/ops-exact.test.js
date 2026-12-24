import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dilateMask } from '../server/imaging/ops.js';
import { labelComponents } from '../server/imaging/edges/morphology.js';

/**
 * The fast forms of these operations must give exactly what the plain definitions give: they
 * decide which pixels of a page are touched, so a single different pixel would matter.
 */

function randomMask(w, h, p, rnd) {
  const m = new Uint8Array(w * h);
  for (let i = 0; i < m.length; i += 1) if (rnd() < p) m[i] = rnd() < 0.5 ? 1 : 200;
  return m;
}
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Plain definition: set where a set pixel lies within `radius` across and within `radius` down. */
function plainDilate(mask, w, h, radius) {
  const r = radius >= 0 ? Math.floor(Math.min(radius, w + h)) : 0;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let hit = 0;
      for (let dy = -r; dy <= r && !hit; dy += 1) {
        for (let dx = -r; dx <= r && !hit; dx += 1) {
          const X = x + dx;
          const Y = y + dy;
          if (X >= 0 && Y >= 0 && X < w && Y < h && mask[Y * w + X]) hit = 1;
        }
      }
      out[y * w + x] = hit;
    }
  }
  return out;
}

/** Plain definition: 8-connected parts, numbered in the order their first pixel is read. */
function plainLabels(mask, w, h) {
  const labels = new Int32Array(w * h);
  let count = 0;
  const area = [0];
  const box = [null];
  for (let i = 0; i < w * h; i += 1) {
    if (!mask[i] || labels[i]) continue;
    count += 1;
    labels[i] = count;
    const stack = [i];
    let a = 0;
    const b = [w, h, -1, -1];
    while (stack.length) {
      const j = stack.pop();
      const x = j % w;
      const y = (j - x) / w;
      a += 1;
      b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const X = x + dx;
          const Y = y + dy;
          const k = Y * w + X;
          if (X >= 0 && Y >= 0 && X < w && Y < h && mask[k] && !labels[k]) {
            labels[k] = count;
            stack.push(k);
          }
        }
      }
    }
    area.push(a);
    box.push(b);
  }
  return { labels, count, area, box };
}

describe('exact image operations', () => {
  it('dilateMask equals the plain definition (any radius, sparse and dense masks)', () => {
    const rnd = seeded(7);
    for (let t = 0; t < 1500; t += 1) {
      const w = 1 + Math.floor(rnd() * 40);
      const h = 1 + Math.floor(rnd() * 40);
      const mask = randomMask(w, h, [0, 0.002, 0.03, 0.3, 0.9, 1][t % 6], rnd);
      const radius = [0, 1, 2.5, 3, 7, 60, -1, 0.4][t % 8];
      assert.deepEqual(dilateMask(mask, w, h, radius), plainDilate(mask, w, h, radius), `case ${t}: ${w}×${h}, radius ${radius}`);
    }
  });

  it('labelComponents equals the plain definition: same parts, same numbers, sizes and boxes', () => {
    const rnd = seeded(11);
    for (let t = 0; t < 1500; t += 1) {
      const w = 1 + Math.floor(rnd() * 45);
      const h = 1 + Math.floor(rnd() * 45);
      const mask = randomMask(w, h, [0, 0.03, 0.2, 0.45, 0.6, 0.95][t % 6], rnd);
      const fast = labelComponents(mask, w, h);
      const plain = plainLabels(mask, w, h);
      assert.equal(fast.count, plain.count, `case ${t}`);
      assert.deepEqual(fast.labels, plain.labels, `case ${t}`);
      for (let l = 1; l <= plain.count; l += 1) {
        assert.equal(fast.area[l], plain.area[l]);
        assert.deepEqual([fast.x0[l], fast.y0[l], fast.x1[l], fast.y1[l]], plain.box[l]);
      }
    }
  });
});
