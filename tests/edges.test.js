import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { buildEdgePage, EDGE_CASES, scoreCleaning } from './helpers/edgePages.js';
import { analyzePage } from '../server/imaging/analysis/analyzePage.js';
import { cleanEdges } from '../server/imaging/edges/cleanEdges.js';
import { closeGray, maxFilter, minFilter, labelComponents, integralMask, rectCount } from '../server/imaging/edges/morphology.js';
import { luma } from '../server/imaging/ops.js';

async function clean(page) {
  const src = { rgb: page.rgb, width: page.width, height: page.height };
  const { metrics, internals } = await analyzePage(src);
  const res = await cleanEdges({ ...src, luma: internals.lumaFull, metrics });
  return { ...res, before: internals.lumaFull, after: res.luma ?? internals.lumaFull };
}
const done = (res) => res.report.operations.filter((o) => o.action !== 'undone');

/** A page drawn with SVG, for layouts the manuscript generator does not cover. */
async function drawn(width, height, svg) {
  const { data } = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#f4f2ec"/>${svg}</svg>`))
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { rgb: new Uint8Array(data), width, height };
}
const LINES = Array.from({ length: 14 }, (_, i) => `<text x="180" y="${300 + i * 70}" font-family="Nirmala UI" font-size="38" fill="#1a1816">அகர முதல எழுத்தெல்லாம் ஆதி பகவன்</text>`).join('');
const darkPixels = (L, w, [x0, y0, x1, y1]) => {
  let n = 0;
  for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) if (L[y * w + x] < 130) n += 1;
  return n;
};

describe('edge cleaning on ground-truth pages', () => {
  for (const kind of Object.keys(EDGE_CASES)) {
    it(`${kind}: removes the artefacts and keeps all text next to the edges`, async () => {
      const page = await buildEdgePage(kind);
      const res = await clean(page);
      const before = scoreCleaning(page, res.before);
      const after = scoreCleaning(page, res.after);
      const types = new Set(done(res).map((o) => o.type));
      for (const t of page.expect) assert.ok(types.has(t), `${t} was not found: ${[...types]}`);
      assert.ok(after.artefactLeft <= 0.02, `artefacts left: ${after.artefactLeft}`);
      assert.ok(after.shadeLeft <= 5, `shade left: ${after.shadeLeft}`);
      assert.ok(after.textKept >= before.textKept - 0.003, `text kept: ${before.textKept} → ${after.textKept}`);
      // Header, page number, marginal note, word at the right edge, and pulli near the corner.
      for (const [name, kept] of Object.entries(after.regionsKept)) assert.ok(kept >= before.regionsKept[name] - 0.01, `${name}: ${kept}`);
      assert.equal(res.rgb.length, page.rgb.length, 'dimensions are unchanged');
      if (kind === 'clean') {
        assert.equal(res.changed, false);
        assert.equal(res.rgb, page.rgb, 'a page without artefacts is passed on untouched');
      } else {
        assert.equal(res.report.checks.characterPixelsTouched, 0);
        assert.ok(res.report.checks.textKeptNearEdges > 0.99);
        assert.ok(res.overlay, 'the detected regions can be shown');
      }
    });
  }
});

describe('each edge is handled on its own', () => {
  for (const side of ['top', 'bottom', 'left', 'right']) {
    it(`${side}: only this edge is changed`, async () => {
      const page = await buildEdgePage('single', { spec: { border: { [side]: [60, 95] }, level: 25, expect: ['dark-border'] } });
      const res = await clean(page);
      assert.deepEqual(done(res).map((o) => `${o.type}@${o.place}`), [`dark-border@${side}`]);
      assert.ok(scoreCleaning(page, res.after).artefactLeft <= 0.01);
      const { width: w, height: h } = page;
      const limit = 130; // deeper than the border and its rim
      let changedElsewhere = 0;
      for (let i = 0; i < w * h; i += 1) {
        const x = i % w;
        const y = (i - x) / w;
        const depth = side === 'top' ? y : side === 'bottom' ? h - 1 - y : side === 'left' ? x : w - 1 - x;
        if (depth > limit && (res.rgb[i * 3] !== page.rgb[i * 3] || res.rgb[i * 3 + 1] !== page.rgb[i * 3 + 1])) changedElsewhere += 1;
      }
      assert.equal(changedElsewhere, 0, 'every other pixel is identical');
    });
  }
});

describe('content that looks like an artefact is kept', () => {
  it('keeps rows of dots (leaders) and dots between words, and removes a stray dot', async () => {
    const leaders = Array.from({ length: 9 }, (_, i) => `<circle cx="${420 + i * 75}" cy="1390" r="4" fill="#1a1816"/>`).join('');
    const page = await drawn(1300, 1800, `${LINES}<text x="180" y="1400" font-family="Nirmala UI" font-size="38" fill="#1a1816">பொருள்</text>${leaders}<text x="1120" y="1400" font-family="Nirmala UI" font-size="38" fill="#1a1816">௧௨</text><circle cx="640" cy="1640" r="5" fill="#1a1816"/>`);
    const res = await clean(page);
    assert.equal(darkPixels(res.after, 1300, [410, 1380, 1030, 1400]), darkPixels(res.before, 1300, [410, 1380, 1030, 1400]));
    assert.equal(darkPixels(res.after, 1300, [630, 1630, 650, 1650]), 0);
  });

  it('keeps a printed table that runs off the page, and a letter cut off by the edge', async () => {
    const rules = [0, 1, 2, 3, 4].map((i) => `<rect x="0" y="${1300 + i * 90}" width="1300" height="4" fill="#1a1816"/>`).join('')
      + [0, 260, 520, 780, 1040, 1296].map((x) => `<rect x="${x}" y="1300" width="4" height="364" fill="#1a1816"/>`).join('');
    const page = await drawn(1300, 1800, `${LINES}${rules}<text x="-16" y="1365" font-family="Nirmala UI" font-size="40" fill="#1a1816">ல</text><text x="-14" y="230" font-family="Nirmala UI" font-size="40" fill="#1a1816">ல</text>`);
    const res = await clean(page);
    for (const box of [[0, 1290, 1299, 1670], [0, 190, 40, 245]]) assert.equal(darkPixels(res.after, 1300, box), darkPixels(res.before, 1300, box));
    assert.ok(res.report.kept.some((k) => k.type === 'frame-line'), 'the table is reported as kept');
  });

  it('keeps a printed frame inside the page', async () => {
    const page = await drawn(1300, 1800, `<rect x="60" y="60" width="1180" height="1680" fill="none" stroke="#1a1816" stroke-width="5"/>${LINES}`);
    const res = await clean(page);
    assert.equal(res.changed, false);
  });
});

describe('safeguards', () => {
  it('undoes a correction that would create new marks, and says so', async () => {
    const page = await buildEdgePage('clean');
    const rgb = new Uint8Array(page.rgb);
    const { width: w, height: h } = page;
    // A very dark, grainy shadow fading into the page: lifting it four times would turn grain into marks.
    let seed = 5;
    const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < 300; x += 1) {
        const f = x < 160 ? 0.3 : 0.3 + 0.7 * ((x - 160) / 140);
        const n = x < 160 ? (rand() - 0.5) * 60 : 0;
        for (let c = 0; c < 3; c += 1) rgb[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, rgb[(y * w + x) * 3 + c] * f + n));
      }
    }
    const res = await clean({ rgb, width: w, height: h });
    const undone = res.report.operations.filter((o) => o.action === 'undone');
    assert.ok(undone.length > 0, res.report.summary);
    assert.match(undone[0].detail, /left unchanged because/);
    assert.equal(res.report.checks.operationsUndone, undone.length);
    if (!done(res).length) assert.equal(res.rgb, rgb);
  });

  it('works at full resolution on pages above 10 megapixels', async () => {
    const page = await buildEdgePage('thick-border');
    const width = page.width * 2;
    const height = page.height * 2;
    const { data } = await sharp(page.rgb, { raw: { width: page.width, height: page.height, channels: 3 } }).resize(width, height, { kernel: 'cubic' }).raw().toBuffer({ resolveWithObject: true });
    const res = await clean({ rgb: new Uint8Array(data), width, height });
    assert.equal(res.rgb.length, width * height * 3);
    const reduced = async (rgb) => luma((await sharp(rgb, { raw: { width, height, channels: 3 } }).resize(page.width, page.height).raw().toBuffer({ resolveWithObject: true })).data, page.width, page.height);
    const s = scoreCleaning(page, await reduced(res.rgb));
    const b = scoreCleaning(page, await reduced(data));
    assert.ok(s.artefactLeft <= 0.02, `artefacts left: ${s.artefactLeft}`);
    assert.ok(s.textKept >= b.textKept - 0.002, `text kept: ${b.textKept} → ${s.textKept}`);
  });
});

describe('morphology', () => {
  const w = 41;
  const h = 33;
  const src = Uint8Array.from({ length: w * h }, (_, i) => (i * 7919) % 251);
  const brute = (a, r, pick) => a.map((_, i) => {
    const x = i % w;
    const y = (i - x) / w;
    let v = a[i];
    for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy += 1) for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx += 1) v = pick(v, a[yy * w + xx]);
    return v;
  });
  it('matches a direct computation', () => {
    for (const r of [1, 4, 9]) {
      const max = brute(src, r, Math.max);
      assert.deepEqual(maxFilter(src, w, h, r), max);
      assert.deepEqual(minFilter(src, w, h, r), brute(src, r, Math.min));
      assert.deepEqual(closeGray(src, w, h, r), brute(max, r, Math.min));
    }
  });
  it('labels components and counts pixels', () => {
    const m = new Uint8Array(w * h);
    for (const [x, y] of [[1, 1], [2, 2], [3, 1], [20, 20], [21, 20]]) m[y * w + x] = 1;
    const c = labelComponents(m, w, h);
    assert.equal(c.count, 2);
    assert.deepEqual([c.area[1], c.area[2]], [3, 2]);
    assert.equal(rectCount(integralMask(m, w, h), w, h, 0, 0, 10, 10), 3);
  });
});
