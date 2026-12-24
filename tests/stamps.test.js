import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { STAMP_PAGES, buildStampPage, scoreStamp } from './helpers/stampPages.js';
import { luma, normalizeByBackground, estimateBackgroundGrid, composeBackground, upsampleGrid } from '../server/imaging/ops.js';
import { detectStamps, hueGap, inkHue, outlineBox, outlineLevel } from '../server/imaging/stamps/detectStamps.js';
import { removeStamps, stampsOff } from '../server/imaging/stamps/removeStamps.js';
import { leastSquares } from '../server/imaging/stamps/leastSquares.js';
import { overlapShare, sameSpot } from '../server/imaging/stamps/decisions.js';

/** The page as the enhancement hands it over: grey, paper evened out. */
async function finished(page) {
  const grey = luma(page.rgb, page.width, page.height);
  const grid = await estimateBackgroundGrid(grey, page.width, page.height);
  return normalizeByBackground(grey, await upsampleGrid(composeBackground(grid), grid.gw, grid.gh, page.width, page.height));
}
const cache = new Map();
/** Every page is built and cleaned once; several checks look at the same result. */
function run(kind) {
  if (!cache.has(kind)) {
    cache.set(kind, (async () => {
      const page = await buildStampPage(kind);
      const img = await finished(page);
      const copy = Uint8Array.from(img);
      const found = await detectStamps(page);
      const result = await removeStamps({ img, rgb: page.rgb, width: page.width, height: page.height, found });
      return { page, img, copy, found, result };
    })());
  }
  return cache.get(kind);
}
const decide = async (kind, action) => {
  const { page, img, found } = await run(kind);
  return removeStamps({ img, rgb: page.rgb, width: page.width, height: page.height, found, decisions: [{ bbox: found.stamps[0].bbox, action }] });
};

describe('geometry and colour helpers', () => {
  it('measures where a point lies on a turned oval and a turned box', () => {
    const oval = { kind: 'ring', cx: 100, cy: 100, a: 50, b: 30, angle: 90 };
    assert.ok(Math.abs(outlineLevel(oval, 100, 150) - 1) < 1e-9);
    assert.ok(Math.abs(outlineLevel(oval, 130, 100) - 1) < 1e-9);
    const box = { kind: 'box', cx: 100, cy: 100, a: 40, b: 20, angle: 0 };
    assert.equal(outlineLevel(box, 140, 110), 1);
    assert.deepEqual(outlineBox(box, 1, 1000, 1000), [60, 80, 140, 120]);
    assert.deepEqual(outlineBox({ ...box, cx: 10 }, 1, 1000, 1000)[0], 0);
  });

  it('tells purple, blue and black ink apart by hue', () => {
    const purple = inkHue(137, 181, 87);
    const blue = inkHue(215, 175, 85);
    assert.ok(hueGap(purple.hue, blue.hue) > 25);
    assert.ok(inkHue(200, 201, 199).chroma < 3);
    assert.equal(hueGap(350, 10), 20);
  });

  it('solves least squares', () => {
    const x = leastSquares([1, 2, 3, 4].map((t) => ({ v: 2 + 3 * t, b: [1, t] })));
    assert.ok(Math.abs(x[0] - 2) < 1e-3 && Math.abs(x[1] - 3) < 1e-3);
  });

  it('recognises the same stamp when its outline shifts a little', () => {
    assert.ok(sameSpot([100, 100, 300, 300], [106, 97, 304, 296]));
    assert.ok(!sameSpot([100, 100, 300, 300], [260, 100, 460, 300]));
    assert.equal(overlapShare([0, 0, 10, 10], [20, 20, 30, 30]), 0);
  });
});

describe('stamps that are removed', () => {
  for (const [kind, spec] of Object.entries(STAMP_PAGES).filter(([, s]) => s.expect === 'removed')) {
    it(`${kind}: found, removed, and every letter, pulli and punctuation mark kept`, async () => {
      const { page, img, copy, result } = await run(kind);
      const { report } = result;
      assert.equal(report.removedCount, spec.stamps.length, JSON.stringify(report.detections));
      for (const d of report.detections) {
        assert.equal(d.confidence, 'high');
        assert.ok(d.reason.length > 20);
      }
      const s = scoreStamp(page, img, result.img);
      assert.ok(s.stampLeft < 0.03, `stamp ink left: ${s.stampLeft}`);
      assert.equal(s.marksKept, s.marks);
      assert.equal(s.smallKept, s.small);
      assert.ok(s.textKept > 0.999, `text kept: ${s.textKept}`);
      assert.deepEqual(img, copy, 'the page before stamp removal must stay as it was');
      assert.equal(result.img.length, img.length);
    });
  }

  it('changes nothing outside the stamp, and never darkens the page', async () => {
    for (const kind of ['over-text', 'rectangular', 'round-black']) {
      const { page, img, result } = await run(kind);
      const boxes = result.report.detections.map((d) => d.bbox);
      let outside = 0;
      let darker = 0;
      for (let i = 0; i < img.length; i += 1) {
        if (img[i] === result.img[i]) continue;
        const x = i % page.width;
        const y = (i - x) / page.width;
        if (!boxes.some((b) => x >= b[0] - 8 && x <= b[2] + 8 && y >= b[1] - 8 && y <= b[3] + 8)) outside += 1;
        if (img[i] - result.img[i] > 12) darker += 1;
      }
      assert.equal(outside, 0, kind);
      assert.ok(darker < 5, `${kind}: ${darker} pixels became darker`);
    }
  });

  it('leaves no visible patch: tone and grain match the paper around it', async () => {
    const { page, img, result } = await run('dark');
    const measure = (data, accept) => {
      let n = 0;
      let sum = 0;
      let squares = 0;
      for (let i = 0; i < data.length; i += 1) {
        if (page.text[i] || !accept(i)) continue;
        n += 1;
        sum += data[i];
        squares += data[i] ** 2;
      }
      return { mean: sum / n, sd: Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)) };
    };
    const inside = measure(result.img, (i) => page.stamp[i]);
    const beside = measure(img, (i) => i > page.width * 2300);
    assert.ok(Math.abs(inside.mean - beside.mean) < 2.5, `${inside.mean} beside ${beside.mean}`);
    assert.ok(inside.sd > 0.4 * beside.sd && inside.sd < 2.5 * beside.sd, `${inside.sd} beside ${beside.sd}`);
  });
});

describe('what must stay', () => {
  for (const [kind] of Object.entries(STAMP_PAGES).filter(([, s]) => s.expect === 'untouched')) {
    it(`${kind}: nothing is removed without the user`, async () => {
      const { img, result } = await run(kind);
      assert.equal(result.changed, false);
      assert.equal(result.img, img);
      assert.equal(result.report.removedCount, 0);
      assert.ok(result.report.detections.every((d) => d.status !== 'removed'));
    });
  }

  it('finds nothing at all on pages without stamps', async () => {
    for (const kind of ['no-stamp', 'round-symbols']) assert.deepEqual((await run(kind)).result.report.detections, []);
  });

  it('explains why a stamp in the ink of the text needs a decision', async () => {
    const number = (await run('black-over-page-number')).result.report;
    assert.equal(number.reviewCount, 1);
    assert.match(number.detections[0].doubt, /page number/);
    const text = (await run('black-over-text')).result.report;
    assert.equal(text.reviewCount, 1);
    assert.ok(text.detections[0].doubt.length > 20);
  });
});

describe('the user decides', () => {
  it('never takes letters away with a black stamp that lies over black text, even when approved', async () => {
    const { page, img } = await run('black-over-text');
    const r = await decide('black-over-text', 'remove');
    const d = r.report.detections[0];
    const s = scoreStamp(page, img, r.img);
    assert.equal(d.status, 'kept');
    assert.match(d.outcome, /cannot be told apart/);
    assert.equal(r.changed, false);
    assert.equal(d.decision, 'remove');
    assert.equal(s.textKept, 1);
  });

  it('approving removes a stamp that was waiting', async () => {
    const { page, img } = await run('colour-logo');
    const r = await decide('colour-logo', 'remove');
    assert.equal(r.report.detections[0].status, 'removed');
    const s = scoreStamp(page, img, r.img);
    assert.ok(s.stampLeft < 0.03, `stamp left ${s.stampLeft}`);
    assert.equal(s.marksKept, s.marks);
  });

  for (const kind of ['over-text', 'over-punctuation', 'over-page-number']) {
    it(`${kind}: approving the full removal still takes no letter, pulli or punctuation mark`, async () => {
      const { page, img } = await run(kind);
      const r = await decide(kind, 'remove');
      const s = scoreStamp(page, img, r.img);
      assert.equal(r.report.detections[0].status, 'removed');
      assert.equal(s.marksKept, s.marks);
      assert.equal(s.smallKept, s.small);
      assert.ok(s.textKept > 0.995, `text kept: ${s.textKept}`);
    });
  }

  it('rejecting keeps a stamp that would have been removed', async () => {
    const { img } = await run('round-purple');
    const r = await decide('round-purple', 'keep');
    assert.equal(r.changed, false);
    assert.equal(r.img, img);
    assert.equal(r.report.detections[0].status, 'kept');
    assert.match(r.report.detections[0].outcome, /rejected/);
  });
});

describe('validation', () => {
  it('does not touch the page when text is wrongly taken for a stamp', async () => {
    const { page, img, found } = await run('round-black');
    // A detection that claims the text block itself is a stamp.
    const s = found.stamps[0];
    const wrong = { ...s, shape: { ...s.shape, kind: 'box', cx: 700, cy: 500, a: 560, b: 330, angle: 0, inner: null }, bbox: [140, 170, 1260, 830] };
    const r = await removeStamps({ img, rgb: page.rgb, width: page.width, height: page.height, found: { stamps: [wrong] } });
    assert.equal(r.changed, false, r.report.summary);
    assert.equal(r.img, img);
    assert.notEqual(r.report.detections[0].status, 'removed');
  });

  it('reports a page where stamp removal is off', () => {
    const r = stampsOff('off');
    assert.equal(r.enabled, false);
    assert.deepEqual(r.detections, []);
  });
});
