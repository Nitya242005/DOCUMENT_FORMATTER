import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import sharp from 'sharp';
import { startTestServer } from './helpers/server.js';
import { buildNoisePage } from './helpers/noisePages.js';
import { cleanNoise } from '../server/imaging/noise/cleanNoise.js';
import { detectNoise } from '../server/imaging/noise/detectNoise.js';
import { buildPage, PAGE_TYPES, rng } from './helpers/manuscripts.js';
import { enhancePage } from '../server/imaging/enhance/enhancePage.js';
import { measurePictures, PICTURE_ROUGHNESS, COLOUR_AREA } from '../server/imaging/analysis/pictures.js';
import { buildStampPage, STAMP_PAGES } from './helpers/stampPages.js';
import { loadRgb } from '../server/imaging/raster.js';

/** Regression tests for the bugs found in the final audit. */
let srv;
before(async () => {
  srv = await startTestServer();
});
after(async () => {
  await srv.close();
});

const rawRequest = (port, text) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
  let out = '';
  socket.on('data', (d) => (out += d));
  socket.on('end', () => resolve(out));
  socket.on('error', () => resolve(out));
});

describe('final audit fixes', () => {
  it('startup cleanup removes only the folders this program creates, never other files in TEMP_ROOT', async () => {
    const own = path.join(srv.tempRoot, '0b5c4a52-8f0e-4d55-9c1e-3f7a2b6d9e10');
    const website = path.join(srv.tempRoot, 'website', 'x');
    const foreignFile = path.join(srv.tempRoot, 'manuscript-original.pdf');
    const foreignDir = path.join(srv.tempRoot, 'My scans');
    await fs.mkdir(own, { recursive: true });
    await fs.mkdir(website, { recursive: true });
    await fs.mkdir(foreignDir, { recursive: true });
    await fs.writeFile(foreignFile, 'not ours');
    await fs.writeFile(path.join(foreignDir, 'page-1.png'), 'not ours');
    await srv.store.initTempRoot();
    await assert.rejects(fs.stat(own));
    await assert.rejects(fs.stat(path.join(srv.tempRoot, 'website')));
    assert.equal(await fs.readFile(foreignFile, 'utf8'), 'not ours');
    assert.equal(await fs.readFile(path.join(foreignDir, 'page-1.png'), 'utf8'), 'not ours');
  });

  it('a malformed upload request is answered with 400, not a server error', async () => {
    const batch = await (await fetch(`${srv.base}/api/batches`, { method: 'POST' })).json();
    const res = await fetch(`${srv.base}/api/batches/${batch.id}/files`, { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x' }, body: 'not multipart' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'UPLOAD_ERROR');
    assert.deepEqual(await fs.readdir(path.join(srv.tempRoot, batch.id, 'uploads')), [], 'nothing is left behind');
  });

  it('a speck removed from a grey area (show-through) takes the grey around it, not a white patch', async () => {
    // Found on a real scan: specks in light-grey show-through were filled with pure paper white.
    const page = await buildNoisePage('isolated-dots');
    const { width, height } = page;
    const img = new Uint8Array(await sharp(page.png).toColourspace('b-w').raw().toBuffer());
    const plan = await detectNoise({ img: new Uint8Array(img), width, height });
    // Grey haze around every speck, as show-through from the other side of the leaf.
    const grey = 205;
    const specks = page.marks.filter((m) => m.type === 'dot').map((m) => [Math.round(m.x), Math.round(m.y)]);
    for (const [sx, sy] of specks) for (let y = -28; y <= 28; y += 1) for (let x = -28; x <= 28; x += 1) {
      const i = (sy + y) * width + sx + x;
      if (x * x + y * y <= 784 && i >= 0 && i < img.length && img[i] > grey) img[i] = grey + ((x * 7 + y * 13) % 5) - 2;
    }
    plan.img = img;
    const r = await cleanNoise({ img, width, height, plan });
    let removed = 0;
    for (const [sx, sy] of specks) {
      if (r.img[sy * width + sx] < 120) continue;
      removed += 1;
      for (let y = -4; y <= 4; y += 1) for (let x = -4; x <= 4; x += 1) {
        const v = r.img[(sy + y) * width + sx + x];
        assert.ok(v <= grey + 8, `speck at ${sx},${sy}: ${v} is a white patch on grey ${grey}`);
      }
    }
    assert.ok(removed >= specks.length - 3, `specks removed: ${removed} of ${specks.length}`);
  });

  it('requests that name another host are refused (DNS rebinding); this computer\'s names work', async () => {
    const port = new URL(srv.base).port;
    const foreign = await rawRequest(port, 'GET /api/config HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n');
    assert.match(foreign, /^HTTP\/1.1 421/);
    assert.match(foreign, /WRONG_HOST/);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
      const ok = await rawRequest(port, `GET /api/health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      assert.match(ok, /^HTTP\/1.1 200/, host);
    }
  });
});

/**
 * A page with a photograph: Tamil text above, a picture below. The picture is a grid of cells
 * of random brightness (lightly blurred): a coloured photo with fine detail, or a faded one
 * with broad, pale shapes.
 */
async function picturePage({ faded = false, seed = 3 } = {}) {
  const page = await buildPage('clean-bw', { scale: 0.5 });
  const { width, height } = page;
  const pw = Math.round(width * 0.8);
  const ph = Math.round(height * 0.45);
  const rand = rng(seed);
  const photo = Buffer.alloc(pw * ph * 3);
  const cell = faded ? 24 : 7;
  const cols = Math.ceil(pw / cell);
  const levels = Array.from({ length: cols * Math.ceil(ph / cell) }, () => rand());
  for (let y = 0; y < ph; y += 1) {
    for (let x = 0; x < pw; x += 1) {
      const v = levels[Math.floor(y / cell) * cols + Math.floor(x / cell)];
      const l = faded ? 160 + 75 * v : 50 + 180 * v;
      const i = (y * pw + x) * 3;
      photo[i] = Math.min(255, l + (faded ? 6 : 40));
      photo[i + 1] = l;
      photo[i + 2] = Math.max(0, l - (faded ? 10 : 50));
    }
  }
  const picture = await sharp(photo, { raw: { width: pw, height: ph, channels: 3 } }).blur(0.8).png().toBuffer();
  const png = await sharp(page.png).composite([{ input: picture, left: Math.round(width * 0.1), top: Math.round(height * 0.5) }]).png().toBuffer();
  return { png, width, height };
}

describe('final audit fix: pages with pictures are kept as scanned in the automatic mode', () => {
  let work;
  before(async () => {
    work = await fs.mkdtemp(path.join(srv.tempRoot, 'pictures-'));
  });
  after(async () => {
    await fs.rm(work, { recursive: true, force: true });
  });

  for (const faded of [false, true]) {
    it(`a ${faded ? 'faded' : 'colour'} photograph is not turned gray, flattened or cleaned; a chosen method still processes it`, async () => {
      const page = await picturePage({ faded });
      const src = path.join(work, `photo-${faded}.png`);
      await fs.writeFile(src, page.png);
      const measured = await measurePictures({ ...(await loadRgb(src)) });
      assert.ok(measured.rough >= PICTURE_ROUGHNESS, `rough ${measured.rough}`);

      const auto = await enhancePage({ pageId: `auto-${faded}`, source: { type: 'image', path: src, format: 'png' }, outDir: work, strategy: 'auto' });
      assert.equal(auto.strategy.id, 'original');
      assert.equal(auto.requestedStrategy, 'auto');
      assert.match(auto.strategy.label, /pictures/);
      assert.equal(auto.output.path, src, 'the original file itself is the output');
      assert.equal(auto.edges.enabled, false);
      assert.equal(auto.noise.enabled, false);
      assert.equal(auto.stamps.enabled, false);
      assert.match(auto.noise.summary, /pictures/);

      const chosen = await enhancePage({ pageId: `manual-${faded}`, source: { type: 'image', path: src, format: 'png' }, outDir: work, strategy: 'minimal' });
      assert.equal(chosen.strategy.id, 'minimal');
      assert.notEqual(chosen.output.path, src);
    });
  }

  it('a printed page with a large light-blue text box is kept as scanned, not given dark bands along the box', async () => {
    const page = await buildPage('clean-bw', { scale: 0.5 });
    const box = { left: Math.round(page.width * 0.08), top: Math.round(page.height * 0.12), width: Math.round(page.width * 0.84), height: Math.round(page.height * 0.4) };
    const tint = await sharp({ create: { width: box.width, height: box.height, channels: 3, background: { r: 196, g: 222, b: 242 } } }).png().toBuffer();
    const png = await sharp(page.png).composite([{ input: tint, left: box.left, top: box.top, blend: 'multiply' }]).png().toBuffer();
    const src = path.join(work, 'blue-box.png');
    await fs.writeFile(src, png);
    const measured = await measurePictures(await loadRgb(src));
    assert.equal(measured.reason, 'colour', JSON.stringify(measured));
    const auto = await enhancePage({ pageId: 'blue-box', source: { type: 'image', path: src, format: 'png' }, outDir: work, strategy: 'auto' });
    assert.equal(auto.strategy.id, 'original');
    assert.match(auto.strategy.label, /colour/);
    assert.equal(auto.output.path, src);
    assert.match(auto.edges.summary, /coloured areas/);
  });

  it('text pages (clean, gray, faded, aged, unevenly lit, dense, dark, low resolution) are not taken for pictures', async () => {
    for (const type of Object.keys(PAGE_TYPES)) {
      const page = await buildPage(type, { scale: 0.5 });
      const { data, info } = await sharp(page.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const m = await measurePictures({ rgb: data, width: info.width, height: info.height });
      assert.ok(!m.picturePage && m.rough < PICTURE_ROUGHNESS * 0.8 && m.colour < COLOUR_AREA / 4, `${type}: rough ${m.rough}, colour ${m.colour}`);
    }
  });

  it('pages with coloured stamps, logos or emblems are still processed (the stamps are handled by stamp removal)', async () => {
    for (const kind of Object.keys(STAMP_PAGES)) {
      const page = await buildStampPage(kind);
      const m = await measurePictures({ rgb: page.rgb, width: page.width, height: page.height });
      assert.ok(!m.picturePage && m.colour < COLOUR_AREA / 4, `${kind}: rough ${m.rough}, colour ${m.colour}`);
    }
  });
});
