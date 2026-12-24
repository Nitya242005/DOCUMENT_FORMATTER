import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { enhancePage } from '../server/imaging/enhance/enhancePage.js';
import { cleanNoise, noiseOff } from '../server/imaging/noise/cleanNoise.js';
import { detectNoise, distanceMap } from '../server/imaging/noise/detectNoise.js';
import { NOISE_PAGES, buildNoisePage, scoreNoise, textMarks } from './helpers/noisePages.js';
import { prepareReference } from '../server/imaging/enhance/qualityGuard.js';

let work;
const results = {};
const gray = async (file) => new Uint8Array(await sharp(file).toColourspace('b-w').raw().toBuffer());

async function run(kind) {
  const page = await buildNoisePage(kind);
  const src = path.join(work, `${kind}.png`);
  await fs.writeFile(src, page.png);
  const r = await enhancePage({ pageId: kind, source: { type: 'image', path: src, format: 'png' }, outDir: work });
  const final = await gray(r.output.path);
  const enhanced = r.files.enhanced ? await gray(r.files.enhanced) : final;
  return { page, r, final, enhanced, score: scoreNoise(page, enhanced, final) };
}

before(async () => {
  work = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-noise-'));
  const kinds = Object.keys(NOISE_PAGES);
  const lane = async () => { while (kinds.length) { const k = kinds.shift(); results[k] = await run(k); } };
  await Promise.all([lane(), lane(), lane()]);
});
after(() => fs.rm(work, { recursive: true, force: true }));

describe('noise removal keeps every genuine mark (known text)', () => {
  for (const kind of Object.keys(NOISE_PAGES)) {
    it(`"${kind}": pulli, punctuation, strokes and thickness are kept`, () => {
      const { score: s, r, page } = results[kind];
      assert.ok(s.smallMarks >= 30, `only ${s.smallMarks} small marks on the test page`);
      assert.equal(s.smallKept, s.smallMarks, `${s.smallMarks - s.smallKept} pulli or punctuation marks lost`);
      assert.ok(s.strokesKept >= 0.999, `strokes kept ${s.strokesKept}`);
      assert.ok(Math.abs(s.thickness) < 0.005, `thickness change ${s.thickness}`);
      assert.equal(r.width, page.width);
      assert.equal(r.height, page.height);
    });
  }
});

describe('noise removal removes what is certainly noise', () => {
  const left = (kind, type) => {
    const n = results[kind].score.noise[type];
    assert.ok(n && n.found >= 5, `the test page shows ${n?.found ?? 0} ${type} marks`);
    return n.left / n.found;
  };
  it('isolated dots', () => assert.ok(left('isolated-dots', 'dot') <= 0.1));
  it('isolated dots around thin letters', () => assert.ok(left('thin-strokes', 'dot') <= 0.1));
  it('isolated dots on faded, low-resolution and punctuation-rich pages', () => {
    assert.ok(left('faded', 'dot') <= 0.15);
    assert.ok(left('low-res', 'dot') <= 0.15);
    assert.ok(left('punctuation', 'dot') <= 0.15);
  });
  it('on dense pages at least half, the rest is left as uncertain', () => assert.ok(left('dense', 'dot') <= 0.5));
  it('marks between lines: most, but not dots that could be a pulli', () => assert.ok(left('between-lines', 'between') <= 0.5));
  it('scratches', () => assert.equal(left('scratches', 'scratch'), 0));
  it('white spots in a dark area', () => assert.equal(left('white-spots', 'white'), 0));
  it('background grain and grey patches', () => {
    const { score, r } = results.grain;
    assert.ok(score.grainAfter < 0.5 * score.grainBefore, `${score.grainBefore} → ${score.grainAfter}`);
    assert.equal(r.noise.method.id, 'combined');
  });
  it('noise touching a letter is left alone', () => assert.equal(left('touching-text', 'touching'), 1));
});

describe('a strategy per page', () => {
  it('leaves a clean page exactly as it was', () => {
    const { r, enhanced, final } = results.clean;
    assert.equal(r.noise.method.id, 'none');
    assert.equal(r.noise.applied, false);
    assert.equal(r.files.enhanced, null);
    assert.deepEqual(final, enhanced);
  });
  it('uses the conservative method on faded and low-resolution pages', () => {
    assert.equal(results.faded.r.noise.method.id, 'conservative');
    assert.equal(results['low-res'].r.noise.method.id, 'conservative');
  });
  it('explains itself: method, reason, operations and checks', () => {
    const { noise } = results['isolated-dots'].r;
    assert.ok(noise.method.label && noise.method.reason && noise.summary);
    assert.ok(noise.operations.some((o) => o.type === 'isolated-dot' && o.action === 'removed' && o.count > 0));
    assert.equal(noise.checks.dotsKept, noise.checks.dotsBesideLetters);
    assert.equal(noise.checks.textPixelsLightened, 0);
    assert.ok(noise.removed.length > 0 && noise.removed[0].bbox.length === 4);
  });
  it('changes nothing but the marks when no background work is needed', () => {
    const { page, enhanced, final } = results['isolated-dots'];
    let changedText = 0;
    for (let i = 0; i < page.text.length; i += 1) if (page.text[i] && enhanced[i] !== final[i]) changedText += 1;
    assert.equal(changedText, 0);
  });
});

/** A page drawn from rectangles: words of box-shaped letters, plus extra marks. */
function drawn(extra = [], { width = 900, height = 700, letters = true } = {}) {
  const img = new Uint8Array(width * height).fill(255);
  const rect = (x, y, w, h, v = 0) => { for (let yy = y; yy < y + h; yy += 1) img.fill(v, yy * width + x, yy * width + x + w); };
  if (letters) {
    for (let line = 0; line < 5; line += 1) {
      for (let k = 0; k < 16; k += 1) {
        const x = 100 + k * 42 + Math.floor(k / 5) * 20;
        const y = 100 + line * 80;
        rect(x, y, 5, 30); rect(x + 22, y, 5, 30); rect(x, y + 25, 27, 5); // a "U"
        if (k % 3 === 0) rect(x + 10, y - 13, 7, 7); // its pulli
      }
    }
  }
  for (const e of extra) rect(...e);
  return { img, width, height };
}
const at = (r, page, x, y) => r.img[y * page.width + x];

describe('decisions on single marks', () => {
  it('keeps the pulli of an open letter like ட், far from any ink', async () => {
    // ட: a short left stem and a long foot; the pulli stands high above the open corner.
    const page = drawn([[100, 540, 5, 30], [100, 565, 40, 5], [124, 532, 7, 7], [150, 540, 5, 30], [172, 540, 5, 30], [150, 565, 27, 5], [195, 540, 5, 30], [217, 540, 5, 30], [195, 565, 27, 5], [500, 640, 7, 7]]);
    const r = await cleanNoise(page);
    assert.equal(at(r, page, 127, 535), 0, 'the pulli was removed');
    assert.equal(at(r, page, 503, 643), 255, 'the isolated dot below was kept');
  });

  it('keeps dotted leaders, colons, and dots on a line; removes the same dot in the empty margin', async () => {
    const leaders = Array.from({ length: 8 }, (_, k) => [300 + k * 40, 560, 7, 7]);
    const page = drawn([[100, 540, 5, 30], [122, 540, 5, 30], [100, 565, 27, 5], ...leaders, [700, 470, 7, 7], [30, 640, 7, 7]]);
    const r = await cleanNoise(page);
    for (const [x, y] of leaders) assert.equal(at(r, page, x + 3, y + 3), 0, `leader dot at ${x}`);
    assert.equal(at(r, page, 33, 643), 255);
  });

  it('keeps small print under a large heading', async () => {
    const width = 900;
    const extra = [];
    for (let k = 0; k < 8; k += 1) extra.push([100 + k * 80, 80, 12, 80], [140 + k * 80, 80, 12, 80], [100 + k * 80, 148, 52, 12]); // 80 px letters
    const small = [];
    for (let k = 0; k < 14; k += 1) small.push([200 + k * 22, 400, 3, 16], [210 + k * 22, 400, 3, 16], [200 + k * 22, 413, 13, 3]);
    const comma = [200 + 14 * 22 - 5, 413, 3, 6];
    const page = drawn([...extra, ...small, comma], { letters: false, width });
    const r = await cleanNoise(page);
    for (const [x, y] of [...small, comma]) assert.equal(at(r, page, x + 1, y + 2), 0, `small print at ${x},${y}`);
  });

  it('keeps marks inside a stamp or picture', async () => {
    const page = drawn([[600, 520, 160, 5], [600, 655, 160, 5], [600, 520, 5, 140], [755, 520, 5, 140], [676, 588, 7, 7], [200, 620, 7, 7]]);
    const r = await cleanNoise(page);
    assert.equal(at(r, page, 679, 591), 0);
    assert.equal(at(r, page, 203, 623), 255);
  });

  it('keeps level lines (rules, underlines) and removes a pale slanted scratch', async () => {
    const page = drawn([[100, 560, 500, 2]]);
    const scratch = [];
    for (let t = 0; t < 200; t += 1) { const i = (580 + Math.floor(t / 2)) * page.width + 640 + t; page.img[i] = 120; scratch.push(i); }
    const r = await cleanNoise(page);
    assert.equal(at(r, page, 300, 560), 0);
    assert.ok(scratch.every((i) => r.img[i] === 255));
  });

  it('does not fill the openings of letters, only specks inside solid areas', async () => {
    const page = drawn([[500, 520, 200, 120]]);
    page.img[580 * page.width + 600] = 255;
    page.img[580 * page.width + 601] = 255;
    const r = await cleanNoise(page);
    assert.equal(at(r, page, 600, 580), 0);
    assert.equal(at(r, page, 112, 110), 255); // inside a "U"
  });

  it('leaves blank and solid dark pages alone', async () => {
    for (const level of [255, 20]) {
      const page = { img: new Uint8Array(400 * 300).fill(level), width: 400, height: 300 };
      const r = await cleanNoise(page);
      assert.equal(r.changed, false);
      assert.equal(r.img, page.img);
      assert.equal(r.report.method.id, 'none');
    }
  });
});

describe('ink spots and stray marks along the page edges', () => {
  // Text: five lines of 16 box letters, 30 px high with 5 px strokes, at x 100–817, y 87–430.
  const blots = [[420, 520, 14, 14], [250, 560, 13, 15], [640, 600, 15, 13]];
  const ditto = [[862, 104, 8, 8], [874, 104, 8, 8]]; // level with the first line, in a far column
  const debris = [
    [300, 690, 120, 10], // a smear along the bottom edge
    [15, 500, 20, 26], // a solid smudge in the left margin
    [12, 300, 30, 4], [46, 296, 5, 12], // a crumb cluster in the margin
  ];
  const pageNumber = [[450, 640, 5, 30], [445, 665, 15, 5]]; // a "1" below the text
  const page = () => drawn([...blots, ...ditto, ...debris, ...pageNumber]);
  const centre = ([x, y, w, h]) => [x + Math.floor(w / 2), y + Math.floor(h / 2)];

  it('removes solid ink spots away from the text and debris along the edges, as their own types', async () => {
    const p = page();
    const r = await cleanNoise(p);
    assert.equal(r.changed, true);
    for (const b of blots) assert.equal(at(r, p, ...centre(b)), 255, `ink spot at ${b}`);
    for (const d of debris) assert.equal(at(r, p, ...centre(d)), 255, `edge debris at ${d}`);
    const types = new Set(r.report.removed.map((m) => m.type));
    assert.ok(types.has('blot') && types.has('edge-mark'), [...types].join(','));
    const ops = new Set(r.report.operations.filter((o) => o.action === 'removed').map((o) => o.type));
    assert.ok(ops.has('blot') && ops.has('edge-mark'), [...ops].join(','));
  });

  it('keeps ditto marks, page numbers, pulli and every letter', async () => {
    const p = page();
    const r = await cleanNoise(p);
    for (const d of ditto) assert.equal(at(r, p, ...centre(d)), 0, `ditto mark at ${d}`);
    for (const n of pageNumber) assert.equal(at(r, p, ...centre(n)), 0, 'page number');
    const clean = drawn([]);
    for (let i = 0; i < clean.img.length; i += 1) {
      if (clean.img[i] === 0) assert.equal(r.img[i], 0, `text pixel ${i % p.width},${Math.floor(i / p.width)}`);
    }
  });

  it('a solid letter-sized mark inside the writing is not an ink spot', async () => {
    // A bold full stop at the end of a line and a filled letter part between words.
    const p = drawn([[790, 122, 12, 12], [355, 180, 14, 14]]);
    const r = await cleanNoise(p);
    assert.equal(at(r, p, 796, 128), 0);
    assert.equal(at(r, p, 362, 187), 0);
  });

  it('passes the check against the original page: removed spots are not counted as lost text', async () => {
    // Many spots: together a large share of the ink, which the original-page check
    // would otherwise count as lost text.
    const extra = [];
    for (let k = 0; k < 12; k += 1) extra.push([120 + k * 57, 515 + (k % 3) * 55 + (k % 2) * 9, 16, 16]);
    const q = drawn([...blots, ...ditto, ...debris, ...pageNumber, ...extra]);
    const pageRef = await prepareReference({ gray: q.img, width: q.width, height: q.height, background: new Uint8Array(q.img.length).fill(255), delta: 60 });
    const r = await cleanNoise({ ...q, pageRef, pageEvaluation: { pass: true } });
    assert.equal(r.changed, true, r.report.reason);
    assert.equal(r.report.reverted ?? false, false);
    for (const b of extra) assert.equal(at(r, q, ...centre(b)), 255, `ink spot at ${b}`);
    assert.ok(r.evaluation?.pass, JSON.stringify(r.evaluation?.reasons));
  });

  it('removes short marks in open paper far from the writing, even a colon-like pair or a letter-sized crumb', async () => {
    // Four lines or more below the text, away from the middle of the page.
    const colon = [[200, 560, 8, 5], [200, 575, 8, 5]];
    const crumb = [700, 560, 14, 7];
    const digit = [620, 560, 5, 16]; // as tall as half a letter: may be a digit, so it stays
    const p = drawn([...colon, crumb, digit]);
    const before = await cleanNoise(drawn([]));
    assert.equal(before.changed, false);
    const r = await cleanNoise(p);
    for (const c of [...colon, crumb]) assert.equal(at(r, p, ...centre(c)), 255, `stray mark at ${c}`);
    assert.equal(at(r, p, ...centre(digit)), 0, 'a digit-height mark');
    const clean = drawn([]);
    for (let i = 0; i < clean.img.length; i += 1) if (clean.img[i] === 0) assert.equal(r.img[i], 0);
  });

  it('keeps bold verse and page numbers in the margin, thicker than the text', async () => {
    // A bold "7" (strokes 9 px, the text's are 5) beside the text, and one level with the top line.
    const seven = (x, y) => [[x, y, 22, 9], [x + 13, y, 9, 30]];
    // Two letter heights from the text, in the edge zone but clear of the edge of the scan.
    const numbers = [...seven(880, 260), ...seven(880, 100)];
    const p = drawn([...numbers, [20, 500, 20, 26]], { width: 960 });
    const r = await cleanNoise(p);
    for (const n of numbers) assert.equal(at(r, p, ...centre(n)), 0, `number stroke at ${n}`);
    assert.equal(at(r, p, 30, 513), 255, 'the smudge beside them still goes');
  });

  it('cleans the edges of a blank page and keeps a page number on it', async () => {
    const smudges = [[10, 300, 14, 14], [20, 360, 18, 12], [880, 120, 12, 16]];
    const seven = [[440, 640, 14, 4], [450, 640, 4, 20]]; // a "7" at the foot of the page
    const p = drawn([...smudges, ...seven], { letters: false });
    const r = await cleanNoise(p);
    for (const s of smudges) assert.equal(at(r, p, ...centre(s)), 255, `smudge at ${s}`);
    assert.equal(at(r, p, 452, 650), 0, 'page number');
    assert.ok(r.report.removed.every((m) => m.type === 'edge-mark' || m.type === 'blot' || m.type === 'isolated-dot'));
  });
});

describe('validation and fallback', () => {
  it('puts back a mark the independent dot check says belongs to a letter', async () => {
    const page = drawn([[500, 640, 7, 7]]);
    const plan = await detectNoise(page);
    // Pretend the detector had taken every pulli.
    const { x0, y0, x1, y1, area } = plan.comps;
    const taken = [];
    for (let l = 1; l <= plan.comps.count; l += 1) if (area[l] === 49 && !plan.removeLabel[l]) taken.push({ l, type: 'isolated-dot', area: 49, bbox: [x0[l], y0[l], x1[l], y1[l]] });
    assert.ok(taken.length >= 25);
    for (const m of taken) { plan.marks.push(m); plan.removeLabel[m.l] = 1; }
    const r = await cleanNoise({ ...page, plan });
    for (const m of taken) assert.equal(at(r, page, m.bbox[0] + 3, m.bbox[1] + 3), 0);
    assert.equal(at(r, page, 503, 643), 255);
    assert.equal(r.report.checks.dotsKept, r.report.checks.dotsBesideLetters);
  });

  it('returns the enhanced page untouched when the cleaned page fails the checks', async () => {
    const page = drawn([]);
    const plan = await detectNoise(page);
    // Pretend a whole letter was called a scratch.
    const l = plan.comps.labels[100 * page.width + 102];
    plan.marks.push({ l, type: 'scratch', area: plan.comps.area[l], bbox: [plan.comps.x0[l], plan.comps.y0[l], plan.comps.x1[l], plan.comps.y1[l]] });
    const r = await cleanNoise({ ...page, plan });
    assert.equal(r.changed, false);
    assert.equal(r.img, page.img);
    assert.equal(r.report.reverted, true);
    assert.equal(r.report.method.id, 'reverted');
  });

  it('can be switched off, and does nothing for "Original"', async () => {
    const src = path.join(work, 'isolated-dots.png');
    const off = await enhancePage({ pageId: 'off', source: { type: 'image', path: src, format: 'png' }, outDir: work, noiseRemoval: false });
    assert.equal(off.noise.enabled, false);
    assert.equal(off.requestedNoiseRemoval, false);
    assert.deepEqual(await gray(off.output.path), results['isolated-dots'].enhanced);
    const original = await enhancePage({ pageId: 'orig', source: { type: 'image', path: src, format: 'png' }, outDir: work, strategy: 'original' });
    assert.equal(original.noise.applied, false);
    assert.equal(original.output.path, src);
    assert.equal(noiseOff('x').applied, false);
  });
});

describe('helpers', () => {
  it('distance map', () => {
    const mask = new Uint8Array(25);
    mask[12] = 1;
    const d = distanceMap(mask, 5, 5);
    assert.equal(d[12], 0);
    assert.equal(d[14], 6);
    assert.equal(d[0], 8);
  });
  it('the test pages really contain pulli and punctuation', () => {
    assert.ok(textMarks(results.punctuation.page).filter((m) => m.small).length > 100);
  });
});
