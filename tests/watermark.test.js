import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PLACES, TEXT_WIDTH, USUAL_PLACE, WATERMARK_TEXT, ZONE, choosePlaces, placeBox, usual } from '../server/watermark/layout.js';
import { findFreeSpace } from '../server/watermark/freeSpace.js';
import { sheetOf } from '../server/watermark/pages.js';
import { frameOf } from '../server/watermark/preview.js';
import { parseOptions, watermarkOn } from '../server/pipeline/options.js';
import { SIZES, pageImage } from './helpers/watermarkPages.js';

const gray = async (png) => {
  const { data, info } = await sharp(png).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data), width: info.width, height: info.height, channels: info.channels };
};
const fullSheet = (w, h) => ({ pageWidth: w, pageHeight: h, x: 0, y: 0, drawWidth: w, drawHeight: h });
const measure = async (options, [w, h] = SIZES.a4) => findFreeSpace(await gray(await pageImage(options)), fullSheet(w, h));
const choose = (space, [width, height] = SIZES.a4) => choosePlaces([{ width, height, space }])[0];

/** Darkest value of the page image inside a watermark box, compared with the paper. */
function covered(raster, box, [w, h]) {
  const s = raster.width / w;
  let darkest = 255;
  for (let y = Math.floor((h - box.y - box.height) * s); y <= (h - box.y) * s; y += 1) for (let x = Math.floor(box.x * s); x <= (box.x + box.width) * s; x += 1) darkest = Math.min(darkest, raster.data[Math.min(raster.height - 1, y) * raster.width + x]);
  return darkest;
}

describe('watermark: text, size and usual place', () => {
  it('has the exact text', () => assert.equal(WATERMARK_TEXT, 'Classical Tamil Digital Library @CICT Chennai'));

  for (const [name, [w, h]] of Object.entries(SIZES)) {
    it(`${name}: centred, near the bottom, in proportion to the page`, () => {
      const b = placeBox(USUAL_PLACE, w, h);
      assert.ok(Math.abs(b.x + b.width / 2 - w / 2) < 1e-6, 'centred');
      assert.ok(b.y > 0.015 * Math.min(w, h) && b.y + b.height < 0.13 * h, `height ${b.y}`);
      assert.ok(b.width <= 0.61 * w && b.width > 0.05 * w);
      assert.ok(Math.abs(b.size / Math.sqrt(w * h) - 0.0142) < 0.003 || b.size === 0.1 * h || Math.abs(b.width - 0.6 * w) < 1e-6);
    });
  }

  it('A4 and landscape A4 get the same size and the same distance from the bottom', () => {
    const [a, b] = [SIZES.a4, SIZES.landscape].map(([w, h]) => placeBox(USUAL_PLACE, w, h));
    assert.ok(Math.abs(a.size - b.size) < 1e-6 && Math.abs(a.y - b.y) < 1e-6);
    assert.ok(a.size > 9 && a.size < 11, `${a.size} pt on A4`);
  });

  it('no place leaves the page or the bottom zone, on any page size', () => {
    for (const [w, h] of [...Object.values(SIZES), [72, 100], [100, 72], [14400, 14400], [3000, 200], [200, 3000]]) {
      let fitting = 0;
      for (let k = 0; k < PLACES.length; k += 1) {
        const b = placeBox(k, w, h);
        if (!b) continue;
        fitting += 1;
        assert.ok(b.x > 0 && b.x + b.width < w && b.y > 0 && b.y + b.height <= ZONE * h + 1e-6);
        assert.ok(Math.abs(b.width - TEXT_WIDTH * b.size) < 1e-6 && b.size <= usual(w, h).size + 1e-9);
      }
      assert.ok(fitting > 20 && placeBox(USUAL_PLACE, w, h), `${w}×${h}: ${fitting} places`);
    }
  });
});

describe('watermark: content is protected', () => {
  it('nothing at the bottom: the usual place', async () => assert.equal(choose(await measure({ bottom: 'nothing' })).status, 'usual'));

  for (const bottom of ['pageNumber', 'footnotes', 'closeToEdge', 'faintNote']) {
    it(`${bottom}: moves to a free place and covers nothing`, async () => {
      const raster = await gray(await pageImage({ bottom }));
      const p = choose(await findFreeSpace(raster, fullSheet(...SIZES.a4)));
      assert.equal(p.status, 'moved', p.note);
      assert.match(p.note, /higher|lower|left|right|smaller/);
      assert.ok(covered(raster, p.box, SIZES.a4) >= 246, `darkest value under the watermark ${covered(raster, p.box, SIZES.a4)}`);
    });
  }

  it('keeps to a page picture that has no free place: not added, with the reason; only on request placed anyway', async () => {
    const space = await measure({ bottom: 'picture' });
    const p = choose(space);
    assert.deepEqual([p.status, p.box], ['none', null]);
    assert.match(p.note, /would cover/);
    const [w, h] = SIZES.a4;
    const forced = choosePlaces([{ width: w, height: h, space, anyway: true }])[0];
    assert.equal(forced.status, 'anyway');
    assert.ok(forced.box);
  });

  it('finds the page number at every resolution', async () => {
    for (const [width, height] of [[620, 877], [1240, 1754], [2480, 3508], [4960, 7016]]) {
      const raster = await gray(await pageImage({ width, height, bottom: 'pageNumber' }));
      const p = choose(await findFreeSpace(raster, fullSheet(...SIZES.a4)));
      assert.equal(p.status, 'moved', `${width} px wide`);
      assert.ok(covered(raster, p.box, SIZES.a4) >= 240, `${width} px wide`);
    }
  });

  it('plain dark paper is free, and the watermark gets a tone that can be read on it', async () => {
    const tones = await Promise.all([252, 140, 40].map(async (level) => {
      const data = new Uint8Array(1240 * 1754).fill(level);
      return choose(await findFreeSpace({ data, width: 1240, height: 1754, channels: 1 }, fullSheet(...SIZES.a4))).tone;
    }));
    assert.deepEqual(tones, [1, 2, 3]);
  });

  it('scattered paper specks do not count as content; a dotted line and small dots do', async () => {
    const [w, h] = [1240, 1754];
    const page = (draw) => {
      const data = new Uint8Array(w * h).fill(250);
      const dot = (x, y, side) => { for (let j = 0; j < side; j += 1) data.fill(40, (y + j) * w + x, (y + j) * w + x + side); };
      draw(dot);
      return findFreeSpace({ data, width: w, height: h, channels: 1 }, fullSheet(...SIZES.a4)).then(choose);
    };
    let seed = 7;
    const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const specks = await page((dot) => { for (let i = 0; i < 1500; i += 1) dot(random(w), 1300 + random(450), 1); });
    assert.notEqual(specks.status, 'none');
    const dots = await page((dot) => { for (let y = 1360; y < 1750; y += 14) for (let x = 4; x < w - 8; x += 40) dot(x + (y % 3) * 9, y, 5); });
    assert.equal(dots.status, 'none', 'dots as large as a full stop are content');
    const lines = await page((dot) => { for (let y = 1360; y < 1750; y += 10) for (let x = 4; x < w - 4; x += 6) dot(x, y, 1); });
    assert.equal(lines.status, 'none', 'dotted lines are content');
  });

  it('the edge of an image on a larger sheet counts as content', async () => {
    const data = new Uint8Array(1500 * 1000).fill(120);
    const sheet = { pageWidth: 595, pageHeight: 842, x: 0, y: 24, drawWidth: 595, drawHeight: 794 };
    const p = choose(await findFreeSpace({ data, width: 1000, height: 1500, channels: 1 }, sheet));
    assert.ok(p.box.y + p.box.height < 24 || p.box.y > 24, `stands across the edge: ${p.box.y}`);
  });
});

describe('watermark: one place throughout a document', () => {
  const [width, height] = SIZES.a4;
  const statuses = (spaces) => choosePlaces(spaces.map((space) => ({ width, height, space })));

  it('pages with a page number at the usual place share another place', async () => {
    const [number, plain] = await Promise.all([measure({ bottom: 'pageNumber' }), measure({ bottom: 'nothing' })]);
    const p = statuses([number, number, plain, number, number, number]);
    assert.equal(new Set(p.map((v) => v.place)).size, 1, 'the same place on every page');
    assert.deepEqual([...new Set(p.map((v) => v.status))], ['common']);
  });

  it('a single full page moves alone; the others keep the usual place', async () => {
    const [number, plain] = await Promise.all([measure({ bottom: 'pageNumber' }), measure({ bottom: 'nothing' })]);
    // In a short document one common, slightly higher place is preferred; one page in twenty does not move the rest.
    const pages = Array.from({ length: 20 }, (_, i) => (i === 3 ? number : plain));
    assert.deepEqual(statuses(pages).map((v) => v.status), pages.map((v, i) => (i === 3 ? 'moved' : 'usual')));
  });

  it('a page that could not be read, or already has the watermark, is reported as such', async () => {
    const plain = await measure({ bottom: 'nothing' });
    const p = choosePlaces([{ width, height, space: plain }, { width, height, space: null }, { width, height, space: plain, already: true }]);
    assert.deepEqual(p.map((v) => v.status), ['usual', 'unchecked', 'already']);
    assert.equal(p[2].box, null);
  });
});

describe('watermark: options and preview geometry', () => {
  it('is on for reviewed documents, on request for direct copies', () => {
    assert.equal(watermarkOn(parseOptions({ enhancement: 'adaptive' })), true);
    assert.equal(watermarkOn(parseOptions({ enhancement: 'adaptive', watermark: false })), false);
    assert.equal(watermarkOn(parseOptions({})), false);
    assert.equal(watermarkOn(parseOptions({ watermark: true })), true);
    assert.throws(() => parseOptions({ watermark: 'yes' }), /true or false/);
  });

  it('the preview shows the whole sheet, with the page image at its own resolution', () => {
    const sheet = sheetOf({ density: 300 }, 2000, 3000, 'a4');
    const f = frameOf(sheet, 2000);
    assert.ok(Math.abs(f.width / f.height - SIZES.a4[0] / SIZES.a4[1]) < 0.001);
    assert.ok(Math.abs(sheet.drawWidth * f.scale - 2000) < 1e-6);
  });
});
