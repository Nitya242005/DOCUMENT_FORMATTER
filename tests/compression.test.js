import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { encodeG4 } from '../server/compression/ccitt.js';
import { encodeJpeg, encodeLossless, greyOf, recodeJpeg, reduceTones } from '../server/compression/encode.js';
import { describeImage, isImage, readSamples, replaceImage } from '../server/compression/images.js';
import { dropRedundant, pageImages, shareImages } from '../server/compression/document.js';
import { LIMITS, compareImages } from '../server/compression/quality.js';
import { packStreams } from '../server/compression/document.js';
import { decodeJbig2, encodeJbig2 } from '../server/compression/jbig2.js';
import { returnsSame } from '../server/compression/verify.js';
import { losslessImage, smallerImage } from '../server/compression/tasks.js';
import { closeCachedDocument, renderPdfPage } from '../server/imaging/pdfRenderer.js';
import { imagePdf, packBits, pixels, randomSource } from './helpers/compressionPdfs.js';

/** Decode Group 4 data with libtiff, an independent reader: the data in a minimal TIFF file. */
async function readG4(data, width, height) {
  const entries = [[256, 4, width], [257, 4, height], [258, 3, 1], [259, 3, 4], [262, 3, 0], [273, 4, 8], [277, 3, 1], [278, 4, height], [279, 4, data.length]];
  const head = Buffer.from('II*\0', 'latin1');
  const at = Buffer.alloc(4);
  at.writeUInt32LE(8 + data.length + (data.length & 1));
  const directory = Buffer.alloc(2 + 12 * entries.length + 4);
  directory.writeUInt16LE(entries.length);
  entries.forEach(([tag, type, value], i) => {
    directory.writeUInt16LE(tag, 2 + 12 * i);
    directory.writeUInt16LE(type, 4 + 12 * i);
    directory.writeUInt32LE(1, 6 + 12 * i);
    if (type === 3) directory.writeUInt16LE(value, 10 + 12 * i);
    else directory.writeUInt32LE(value, 10 + 12 * i);
  });
  const tiff = Buffer.concat([head, at, data, Buffer.alloc(data.length & 1), directory]);
  return sharp(tiff, { limitInputPixels: false }).toColourspace('b-w').raw().toBuffer();
}

const sameBits = async (bits, width, height, label) => {
  const back = await readG4(encodeG4(bits, width, height), width, height);
  const stride = (width + 7) >> 3;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const want = (bits[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
      if (back[y * width + x] !== want) assert.fail(`${label}: pixel ${x},${y} is ${back[y * width + x]}, not ${want}`);
    }
  }
};

describe('CCITT Group 4 encoder', () => {
  it('an independent reader gets every pixel back: random patterns, all widths, long runs', async () => {
    const random = randomSource(3);
    for (const [width, height, density] of [[1, 1, 0.5], [7, 9, 0.5], [8, 8, 0.1], [9, 40, 0.9], [63, 30, 0.02], [65, 30, 0.5], [640, 60, 0.004], [2561, 20, 0.001], [6000, 12, 0.0004], [6001, 12, 0.3]]) {
      const stride = (width + 7) >> 3;
      const bits = Buffer.alloc(stride * height);
      for (let y = 0; y < height; y += 1) {
        let v = random() < 0.5;
        for (let x = 0; x < width; x += 1) {
          if (random() < density) v = !v;
          if (v) bits[y * stride + (x >> 3)] |= 128 >> (x & 7);
        }
      }
      await sameBits(bits, width, height, `${width}×${height}`);
    }
  });

  it('all white, all black and checkered pages', async () => {
    for (const byte of [255, 0, 0xaa]) await sameBits(Buffer.alloc(200 * 90, byte), 1600, 90, String(byte));
  });

  it('a Tamil page comes back exactly, far smaller than with Flate', async () => {
    const page = await pixels({ kind: 'bw' });
    const bits = packBits(page);
    await sameBits(bits, page.width, page.height, 'page');
    assert.ok(encodeG4(bits, page.width, page.height).length < zlib.deflateSync(bits, { level: 9 }).length);
  });
});

/** Store an encoded image in a PDF the way the stage does, and read it from there. */
async function throughPdf(page, encoded) {
  const doc = await PDFDocument.load(await imagePdf([page]));
  const [[ref]] = pageImages(doc).pages;
  if (encoded) replaceImage(doc.context, ref, doc.context.lookup(ref), encoded);
  const again = await PDFDocument.load(await doc.save());
  const stream = again.context.lookup(pageImages(again).pages[0][0]);
  return { stream, image: describeImage(stream), dict: stream.dict };
}

/** The stored pixels as PDF.js, an independent reader, shows them: one screen pixel for each. */
async function asShown(page, encoded, channels = 1) {
  const doc = await PDFDocument.load(await imagePdf([{ ...page, size: [page.width, page.height] }]));
  const [[ref]] = pageImages(doc).pages;
  replaceImage(doc.context, ref, doc.context.lookup(ref), encoded);
  const file = path.join(os.tmpdir(), `cict-shown-${process.pid}-${Math.round(performance.now() * 1000)}.pdf`);
  await fs.writeFile(file, await doc.save());
  try {
    const r = await renderPdfPage(file, 0, 72);
    assert.deepEqual([r.width, r.height], [page.width, page.height]);
    if (channels === 3) return Buffer.from(r.rgb);
    const grey = greyOf(Buffer.from(r.rgb));
    assert.ok(grey, 'no colour appeared');
    return grey;
  } finally {
    await closeCachedDocument();
    await fs.rm(file, { force: true });
  }
}

describe('JBIG2 encoder', () => {
  it('an independent reader gets every pixel back: random patterns, all widths, equal rows, long runs', async () => {
    const random = randomSource(5);
    for (const [width, height, density] of [[3, 5, 0.5], [8, 8, 0.1], [9, 40, 0.9], [65, 30, 0.5], [640, 200, 0.004], [2561, 90, 0.001], [1237, 301, 0.5]]) {
      const stride = (width + 7) >> 3;
      const bits = Buffer.alloc(stride * height);
      for (let y = 0; y < height; y += 1) {
        if (y % 5 === 3) bits.copy(bits, y * stride, (y - 1) * stride, y * stride);
        else for (let x = 0, v = random() < 0.5; x < width; x += 1) {
          if (random() < density) v = !v;
          if (v) bits[y * stride + (x >> 3)] |= 128 >> (x & 7);
        }
      }
      const data = Buffer.alloc(width * height);
      for (let i = 0; i < data.length; i += 1) data[i] = (bits[Math.floor(i / width) * stride + ((i % width) >> 3)] >> (7 - ((i % width) & 7))) & 1 ? 255 : 0;
      const stored = encodeJbig2(bits, width, height);
      const encoded = { data: stored, filter: 'jbig2', bits: 1, space: 'gray' };
      assert.ok((await asShown({ data, width, height, channels: 1 }, encoded)).equals(data), `${width}×${height}`);
      assert.equal(await returnsSame(encoded, bits, { width, height, channels: 1, bits: 1 }), true);
      assert.equal(decodeJbig2(stored, width, height).length, stride * height);
    }
  });

  it('a Tamil page is smaller than as fax data', async () => {
    const page = await pixels({ kind: 'bw' });
    const bits = packBits(page);
    assert.ok(encodeJbig2(bits, page.width, page.height).length < 0.95 * encodeG4(bits, page.width, page.height).length);
  });
});

describe('lossless storage', () => {
  for (const [kind, method] of [['bw', /JBIG2/], ['grey', /Flate/], ['grain', /Flate/], ['photo', /Flate/], ['colour', /colour/]]) {
    it(`${kind}: exactly the same pixels, and smaller`, async () => {
      const page = await pixels({ kind });
      const encoded = await encodeLossless(page.data, page);
      assert.ok(await returnsSame(encoded, page.data, page));
      assert.match(encoded.method, method);
      assert.ok(encoded.data.length < zlib.deflateSync(page.data, { level: 6 }).length * 1.001);
      const { stream, image, dict } = await throughPdf(page, encoded);
      assert.deepEqual([image.width, image.height], [page.width, page.height]);
      if (encoded.filter === 'jbig2') {
        assert.equal(dict.get(PDFName.of('BitsPerComponent')).asNumber(), 1);
        assert.ok((await asShown(page, encoded)).equals(page.data));
      } else if (encoded.space === 'palette') assert.ok((await asShown(page, encoded)).equals(page.data));
      else assert.ok(Buffer.from(await readSamples(stream.contents, image)).equals(page.data));
    });
  }

  it('grey pixels saved in colour are stored as grey; few tones as a palette with the same values', async () => {
    const page = await pixels({ kind: 'grey' });
    const rgb = Buffer.alloc(page.data.length * 3, 0);
    page.data.forEach((v, i) => rgb.fill(v, 3 * i, 3 * i + 3));
    assert.ok(greyOf(rgb).equals(page.data));
    assert.notEqual((await encodeLossless(rgb, { ...page, channels: 3 })).space, 'rgb');
    assert.ok(await returnsSame(await encodeLossless(rgb, { ...page, channels: 3 }), rgb, { ...page, channels: 3 }));
    rgb[4] ^= 1;
    assert.equal(greyOf(rgb), null, 'one coloured pixel keeps the colour');
    const tones = Buffer.from(page.data.map((v) => [3, 90, 170, 201, 251][Math.min(4, v >> 5)]));
    const encoded = await encodeLossless(tones, page);
    assert.deepEqual([encoded.space, encoded.bits, encoded.palette], ['palette', 4, { base: 'gray', values: [3, 90, 170, 201, 251] }]);
    const { stream, dict } = await throughPdf(page, encoded);
    const table = dict.lookup(PDFName.of('ColorSpace')).lookup(3).asBytes();
    const packed = zlib.inflateSync(stream.contents);
    const stride = Math.ceil(page.width / 2);
    for (let i = 0; i < tones.length; i += 97) {
      const [x, y] = [i % page.width, Math.floor(i / page.width)];
      assert.equal(table[(packed[y * stride + (x >> 1)] >> (x & 1 ? 0 : 4)) & 15], tones[i]);
    }
  });

  it('reads JPEG, Flate and uncompressed images; fax images only where they get smaller; nothing gained: null', async () => {
    const page = await pixels({ kind: 'bw' });
    for (const store of ['flate', 'none', 'jpeg']) {
      const { stream, image } = await throughPdf({ ...page, store });
      const { encoded } = await losslessImage({ bytes: stream.contents, image });
      assert.ok(encoded && encoded.data.length < stream.contents.length, store);
      const again = await throughPdf({ ...page, store }, encoded);
      assert.equal((await losslessImage({ bytes: again.stream.contents, image: again.image })).encoded, null);
    }
    const fax = await throughPdf({ ...page, store: 'g4' });
    const { encoded, used } = await losslessImage({ bytes: fax.stream.contents, image: fax.image });
    assert.deepEqual([encoded.filter, used.colour], ['jbig2', 'Black and white']);
    assert.ok((await asShown({ ...page, store: 'g4' }, encoded)).equals(page.data));
    const noise = await pixels({ kind: 'static', width: 200, height: 200 });
    const { stream, image } = await throughPdf(noise);
    assert.equal((await losslessImage({ bytes: stream.contents, image })).encoded, null);
  });

  it('a JPEG is packed better with exactly the same decoded pixels: grey, colour and reduced colour resolution', async () => {
    for (const [kind, chromaSubsampling] of [['grain', '4:4:4'], ['colour', '4:4:4'], ['colour', '4:2:0']]) {
      const page = await pixels({ kind, grain: 40 });
      const jpeg = await sharp(page.data, { raw: page }).toColourspace(page.channels === 1 ? 'b-w' : 'srgb').jpeg({ quality: 90, chromaSubsampling, optimiseCoding: false }).withExif({ IFD0: { Copyright: 'x'.repeat(500) } }).toBuffer();
      const out = await recodeJpeg(jpeg);
      assert.ok(out.length < 0.95 * jpeg.length, `${kind}: ${out.length} of ${jpeg.length}`);
      const [a, b] = await Promise.all([jpeg, out].map((data) => sharp(data).raw().toBuffer()));
      assert.ok(a.equals(b));
      assert.equal((await sharp(out).metadata()).exif, undefined, 'data that no PDF reader uses is gone');
    }
    assert.equal(await recodeJpeg(Buffer.from('not a JPEG')), null);
  });

  it('few colours are numbered; the colours come back exactly', async () => {
    const data = Buffer.alloc(300 * 200 * 3);
    for (let i = 0; i < 60_000; i += 1) data.set([[250, 248, 240], [20, 30, 90], [180, 20, 30]][(i >> 5) % 7 === 0 ? 1 : i % 41 === 0 ? 2 : 0], 3 * i);
    const page = { data, width: 300, height: 200, channels: 3 };
    const encoded = await encodeLossless(data, page);
    assert.deepEqual([encoded.space, encoded.palette.base, encoded.palette.values.length], ['palette', 'rgb', 9]);
    assert.ok(await returnsSame(encoded, data, page));
    assert.ok((await asShown(page, encoded, 3)).equals(data));
  });

  it('the proof notices a single changed pixel in every form', async () => {
    for (const kind of ['bw', 'grey', 'colour']) {
      const page = await pixels({ kind, width: 300, height: 400 });
      const encoded = await encodeLossless(page.data, page);
      const other = Buffer.from(page.data);
      other[other.length - 5] ^= 255;
      assert.equal(await returnsSame(encoded, page.data, page), true, kind);
      assert.equal(await returnsSame(encoded, other, page), false, kind);
    }
  });
});

describe('quality check', () => {
  it('accepts the same image and small tone changes', async () => {
    const page = await pixels({ kind: 'grain' });
    assert.deepEqual(compareImages(page.data, page.data, page), { dot: 0, tone: 0, detail: 1, psnr: 99, peak: 0, pass: true, reasons: [] });
    const fewer = reduceTones(page.data, 64);
    const c = compareImages(page.data, fewer, page);
    assert.ok(c.pass && c.peak <= 3, JSON.stringify(c));
  });

  it('refuses a single lost pulli on a full page', async () => {
    const page = await pixels({ kind: 'grey', width: 2480, height: 3508, bottom: 'nothing' });
    const withDot = Buffer.from(page.data);
    for (let y = 0; y < 5; y += 1) for (let x = 0; x < 5; x += 1) withDot[(3300 + y) * 2480 + 1200 + x] = 40;
    const c = compareImages(withDot, page.data, page);
    assert.equal(c.pass, false);
    assert.ok(c.psnr > 55, 'the average alone would not have shown it');
    assert.match(c.reasons.join(), /small dots/);
  });

  it('refuses blur, a smaller resolution, darkening and coarse JPEG', async () => {
    const page = await pixels({ kind: 'grey' });
    const raw = { raw: { width: page.width, height: page.height, channels: 1 } };
    const image = () => sharp(page.data, raw);
    const variants = {
      blur: await image().blur(0.8).toColourspace('b-w').raw().toBuffer(),
      'half resolution': await sharp(await image().resize(620, 877).toColourspace('b-w').raw().toBuffer(), { raw: { width: 620, height: 877, channels: 1 } }).resize(1240, 1754, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer(),
      darker: Buffer.from(page.data.map((v) => v * 0.95)),
      'JPEG 60': (await encodeJpeg(page.data, page, 60)).samples,
    };
    for (const [name, data] of Object.entries(variants)) assert.equal(compareImages(page.data, data, page).pass, false, name);
  });

  it('fewer tones: no value moves by more than about half a step; black and white stay', async () => {
    const page = await pixels({ kind: 'photo' });
    for (const count of [64, 32, 16]) {
      const out = reduceTones(page.data, count);
      let worst = 0;
      for (let i = 0; i < out.length; i += 1) worst = Math.max(worst, Math.abs(out[i] - page.data[i]));
      assert.ok(worst <= (0.85 * 255) / (count - 1) + 1, `${count}: ${worst}`);
      assert.ok(new Set(out).size <= count);
      assert.equal(Math.min(...new Set(out)), Math.min(...new Set(page.data)));
      assert.equal(Math.max(...new Set(out)), Math.max(...new Set(page.data)));
    }
  });

  it('a compressed image is only returned when it passes; what cannot pass is refused with reasons', async () => {
    const level = { tones: 16, quality: 88 };
    const run = async (page) => {
      const { stream, image } = await throughPdf(page);
      return smallerImage({ bytes: stream.contents, image, level });
    };
    const text = await run(await pixels({ kind: 'grey' }));
    assert.ok(text.encoded && text.check.pass && text.check.detail >= LIMITS.detail);
    const noise = await run(await pixels({ kind: 'static', width: 400, height: 400 }));
    assert.equal(noise.encoded, null);
    assert.ok(noise.reasons.length > 0);
  });
});

describe('structure of the PDF', () => {
  it('identical images are shared, unused objects and thumbnails go, pages stay', async () => {
    const page = await pixels({ kind: 'grain', width: 400, height: 500 });
    const doc = await PDFDocument.load(await imagePdf([page, page, { ...page, text: 'Text' }]));
    const before = (await doc.save()).length;
    doc.context.register(doc.context.stream(Buffer.alloc(50_000, 7)));
    doc.getPages()[0].node.set(PDFName.of('Thumb'), doc.context.register(doc.context.stream(Buffer.alloc(9000, 1))));
    assert.equal(shareImages(doc), 2);
    assert.ok(dropRedundant(doc) >= 2);
    const bytes = await doc.save();
    assert.ok(bytes.length < 0.4 * before);
    const again = await PDFDocument.load(bytes);
    assert.equal(again.getPageCount(), 3);
    assert.equal(again.context.enumerateIndirectObjects().filter(([, o]) => isImage(o)).length, 1);
    assert.deepEqual(pageImages(again).pages.map((p) => p.length), [1, 1, 1]);
    assert.ok(again.getPages()[2].node.Resources().lookup(PDFName.of('Font')), 'the text keeps its font');
    assert.ok(again.context.enumerateIndirectObjects().every(([, o]) => !(o instanceof PDFRawStream) || o.contents.length !== 50_000));
  });

  it('fonts and other data are shared and packed; the document information stays', async () => {
    const page = await pixels({ kind: 'grain', width: 200, height: 200 });
    const doc = await PDFDocument.load(await imagePdf([page, { ...page, text: 'Text' }]));
    doc.setTitle('Kuṟiñcippāṭṭu');
    const { context } = doc;
    const font = Buffer.from('font data '.repeat(500));
    const refs = [0, 1].map(() => context.register(context.stream(font)));
    const xmp = context.register(context.stream(Buffer.from('<x:xmpmeta/>'.repeat(50)), { Type: 'Metadata', Subtype: 'XML' }));
    doc.catalog.set(PDFName.of('Metadata'), xmp);
    refs.forEach((ref, i) => doc.catalog.set(PDFName.of(`Own${i}`), ref));
    assert.equal(shareImages(doc), 1);
    assert.equal(doc.catalog.get(PDFName.of('Own0')), doc.catalog.get(PDFName.of('Own1')));
    assert.ok(packStreams(doc) > 4000);
    dropRedundant(doc);
    const again = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    assert.ok(zlib.inflateSync(again.catalog.lookup(PDFName.of('Own0')).contents).equals(font));
    assert.equal(Buffer.from(again.catalog.lookup(PDFName.of('Metadata')).contents).toString(), '<x:xmpmeta/>'.repeat(50));
    assert.equal(again.getTitle(), 'Kuṟiñcippāṭṭu');
  });
});
