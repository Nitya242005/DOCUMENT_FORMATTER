import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { PDFDocument, PDFRawStream, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } from 'pdf-lib';
import { encodePage, comparePdfs } from '../server/compression/tasks.js';
import { replaceImage } from '../server/compression/images.js';
import { WorkerPool, taskPriority } from '../server/services/workerPool.js';

/**
 * Enhanced pages are stored in their smallest lossless form while the PDF is built. A PDF reader
 * must show exactly the pixels of the plain form used before, for every kind of page.
 */
let dir;
before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-encode-')); });
after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
async function page(name, kind) {
  const w = 600;
  const h = 800;
  const rnd = seeded(name.length * 31);
  const channels = kind === 'colour' ? 3 : 1;
  const data = Buffer.alloc(w * h * channels, 255);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const text = y % 40 < 14 && x > 60 && x < 540 && (x * 7 + y * 3) % 23 < 9; // strokes like lines of text
      const i = (y * w + x) * channels;
      if (kind === 'bw') data[i] = text ? 0 : 255;
      else if (kind === 'tones') data[i] = text ? [0, 40, 90][(x + y) % 3] : [255, 250, 245, 238][(x >> 4) % 4];
      else if (kind === 'grey') data[i] = text ? 20 + Math.floor(rnd() * 60) : 200 + Math.floor(rnd() * 56);
      else for (let c = 0; c < 3; c += 1) data[i + c] = text ? 30 * c : 230 + Math.floor(rnd() * 25) - 10 * c;
    }
  }
  const file = path.join(dir, `${name}.png`);
  await sharp(data, { raw: { width: w, height: h, channels } }).png().toFile(file);
  return file;
}
async function pdfOf(pngs, form) {
  const doc = await PDFDocument.create();
  for (const png of pngs) {
    let ref;
    let width;
    let height;
    if (form === 'plain') {
      const { data, info } = await sharp(png).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
      ({ width, height } = info);
      const c = zlib.deflateSync(data, { level: 6 });
      ref = doc.context.register(PDFRawStream.of(doc.context.obj({ Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: info.channels === 1 ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode', Length: c.length }), c));
    } else {
      const r = await encodePage({ path: png, full: form === 'full' });
      ({ width, height } = r);
      if (form === 'quick') assert.notEqual(r.encoded.space, 'palette', 'no palette without the full search: checked losses stay possible');
      const placeholder = PDFRawStream.of(doc.context.obj({ Type: 'XObject', Subtype: 'Image', Width: width, Height: height }), new Uint8Array(0));
      ref = doc.context.register(placeholder);
      replaceImage(doc.context, ref, placeholder, r.encoded);
    }
    const p = doc.addPage([width / 2, height / 2]);
    const name = p.node.newXObject('Im', ref);
    p.pushOperators(pushGraphicsState(), concatTransformationMatrix(width / 2, 0, 0, height / 2, 0, 0), drawObject(name), popGraphicsState());
  }
  const file = path.join(dir, `${form}.pdf`);
  const bytes = await doc.save();
  await fs.writeFile(file, bytes);
  return { file, size: bytes.length };
}

describe('lossless page forms', () => {
  it('black and white, few tones, grey and colour pages: exactly the same pixels, and not larger', async () => {
    const pngs = [await page('bw', 'bw'), await page('tones', 'tones'), await page('grey', 'grey'), await page('colour', 'colour')];
    const plain = await pdfOf(pngs, 'plain');
    for (const form of ['quick', 'full']) {
      const made = await pdfOf(pngs, form);
      const r = await comparePdfs({ before: plain.file, after: made.file, pages: [0, 1, 2, 3], dpi: 144 });
      assert.deepEqual([r.wrong, r.unread, r.worst.peak], [[], [], 0], `${form}: every pixel the same`);
      assert.ok(made.size <= plain.size, `${form}: ${made.size} <= ${plain.size}`);
    }
  });
});

describe('worker priority', () => {
  it('work for a single upload goes ahead of bulk work; each keeps its own order', () => {
    const pool = new WorkerPool('unused.js', 1);
    pool.pump = () => {}; // only the queue is looked at
    taskPriority.run(0, () => { pool.run({ n: 'bulk 1' }); pool.run({ n: 'bulk 2' }); });
    pool.run({ n: 'single 1' });
    taskPriority.run(0, () => pool.run({ n: 'bulk 3' }));
    pool.run({ n: 'single 2' });
    assert.deepEqual(pool.queue.map((q) => q.task.n), ['single 1', 'single 2', 'bulk 1', 'bulk 2', 'bulk 3']);
  });
});
