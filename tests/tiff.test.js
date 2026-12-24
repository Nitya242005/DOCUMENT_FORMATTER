import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildPage } from './helpers/manuscripts.js';
import { sniffType } from '../server/utils/fileTypes.js';

/** TIF/TIFF scans: uploaded, checked, kept without any loss and processed like PNG and JPG pages. */
let srv;
let api;
const tiffs = {};
let pagePng;

before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  const page = await buildPage('clean-bw', { scale: 0.5 });
  pagePng = page.png;
  const grey = sharp(page.png).greyscale();
  tiffs.bilevel = await grey.clone().threshold(128).toColourspace('b-w').tiff({ compression: 'ccittfax4', bitdepth: 1, xres: 11.811, yres: 11.811 }).toBuffer();
  tiffs.colour = await sharp(page.png).tint({ r: 200, g: 180, b: 120 }).tiff({ compression: 'lzw', xres: 11.811, yres: 11.811 }).toBuffer();
  tiffs.grey16 = await grey.clone().toColourspace('grey16').tiff({ compression: 'deflate' }).toBuffer();
  tiffs.cmyk = await sharp(page.png).toColourspace('cmyk').tiff({ compression: 'lzw' }).toBuffer();
});
after(async () => {
  await srv.close();
});

/** A minimal uncompressed 8-bit gray TIFF with `pages` pages of 2 × 2 pixels. */
function multiPageTiff(pages) {
  const entries = 8;
  const ifdSize = 2 + entries * 12 + 4;
  const buf = Buffer.alloc(8 + pages * (ifdSize + 4));
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  for (let p = 0; p < pages; p += 1) {
    const ifd = 8 + p * (ifdSize + 4);
    const data = ifd + ifdSize;
    const tags = [[256, 3, 2], [257, 3, 2], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, data], [278, 3, 2], [279, 4, 4]];
    buf.writeUInt16LE(entries, ifd);
    tags.forEach(([tag, type, value], k) => {
      const at = ifd + 2 + k * 12;
      buf.writeUInt16LE(tag, at);
      buf.writeUInt16LE(type, at + 2);
      buf.writeUInt32LE(1, at + 4);
      if (type === 3) buf.writeUInt16LE(value, at + 8);
      else buf.writeUInt32LE(value, at + 8);
    });
    buf.writeUInt32LE(p + 1 < pages ? ifd + ifdSize + 4 : 0, ifd + 2 + entries * 12);
    buf.fill(0x80 + p, data, data + 4);
  }
  return buf;
}

const rawOf = async (input) => sharp(input).rotate().removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });

describe('TIF/TIFF images', () => {
  it('are recognised by their contents (little- and big-endian, BigTIFF)', () => {
    assert.equal(sniffType(Buffer.from('49492a00', 'hex')), 'tiff');
    assert.equal(sniffType(Buffer.from('4d4d002a', 'hex')), 'tiff');
    assert.equal(sniffType(Buffer.from('49492b00', 'hex')), 'tiff');
    assert.equal(sniffType(tiffs.bilevel), 'tiff');
  });

  it('upload as .tif and .tiff (black-and-white fax-coded, colour, 16-bit gray, CMYK) and keep every pixel', async () => {
    const batchId = await api.createBatch();
    const names = { bilevel: 'பக்கம் 1.tif', colour: 'page-2.TIFF', grey16: 'page-3.tiff', cmyk: 'page-4.tif' };
    for (const [key, name] of Object.entries(names)) {
      const up = await api.upload(batchId, name, tiffs[key]);
      assert.equal(up.status, 201, `${name}: ${JSON.stringify(up.body)}`);
      assert.equal(up.body.file.kind, 'image');
      assert.equal(up.body.file.sourceFormat, 'tiff');
      assert.equal(up.body.file.name, name);
      assert.equal(up.body.file.hasThumbnail, true);
    }
    const batch = srv.store.getBatch(batchId);
    const records = [...batch.files.values()];
    for (const [key, record] of Object.entries(names).map(([k], i) => [k, records[i]])) {
      // The working copy is a PNG with the very same pixels and resolution.
      assert.match(record.path, /\.png$/);
      const [a, b] = await Promise.all([rawOf(tiffs[key]), rawOf(record.path)]);
      assert.equal(b.info.width, a.info.width);
      assert.equal(b.info.height, a.info.height);
      if (key !== 'cmyk') assert.ok(a.data.equals(b.data), `${key}: pixels changed`);
      if (key === 'grey16') assert.equal((await sharp(record.path).metadata()).depth, 'ushort', '16-bit depth kept');
    }
    assert.equal(records[0].density, 300);
    assert.equal(Math.round((await sharp(records[0].path).metadata()).density), 300, 'DPI kept');
    // Only the working copies remain in the uploads folder.
    const uploads = await fs.readdir(path.dirname(records[0].path));
    assert.equal(uploads.length, 4);
    assert.ok(uploads.every((f) => f.endsWith('.png')));
  });

  it('are refused when the contents are not TIFF, when the same TIFF is uploaded twice, or with several pages', async () => {
    const batchId = await api.createBatch();
    const fake = await api.upload(batchId, 'notes.tif', Buffer.from('just some text, not an image'));
    assert.equal(fake.status, 415);
    assert.match(fake.body.error.message, /not a real PDF, JPG, PNG or TIFF file/);
    assert.equal((await api.upload(batchId, 'a.tif', tiffs.bilevel)).status, 201);
    const twice = await api.upload(batchId, 'b.tif', tiffs.bilevel);
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error.code, 'DUPLICATE_FILE');
    const multi = await api.upload(batchId, 'book.tif', multiPageTiff(3));
    assert.equal(multi.status, 422);
    assert.equal(multi.body.error.code, 'MULTIPAGE_TIFF');
    assert.match(multi.body.error.message, /contains 3 pages/);
    const other = await api.upload(batchId, 'notes.bmp', tiffs.bilevel);
    assert.match(other.body.error.message, /TIF\/TIFF images are accepted/);
    const left = await fs.readdir(path.dirname([...srv.store.getBatch(batchId).files.values()][0].path));
    assert.equal(left.length, 1, 'refused uploads leave nothing behind');
  });

  it('become a PDF without enhancement: one page each, original size from the DPI', async () => {
    const batchId = await api.createBatch();
    await api.upload(batchId, 'p1.tif', tiffs.bilevel);
    await api.upload(batchId, 'p2.tif', tiffs.colour);
    await api.upload(batchId, 'p3.jpg', await sharp(pagePng).jpeg().toBuffer());
    const res = await api.json('POST', `/api/batches/${batchId}/jobs`, { options: { enhancement: 'none', pageSize: 'original', watermark: false } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const job = await api.waitForJob(res.body.id, 60000);
    assert.equal(job.status, 'completed', JSON.stringify(job.error));
    const pdf = await PDFDocument.load((await api.download(job.id)).bytes);
    assert.equal(pdf.getPageCount(), 3);
    const meta = await sharp(tiffs.bilevel).metadata();
    const { width, height } = pdf.getPage(0).getSize();
    assert.ok(Math.abs(width - (meta.width / 300) * 72) < 0.5 && Math.abs(height - (meta.height / 300) * 72) < 0.5, `${width}×${height}`);
  });

  it('are processed by adaptive enhancement, reviewed and built into the final PDF', async () => {
    const batchId = await api.createBatch();
    await api.upload(batchId, 'p1.tif', tiffs.bilevel);
    await api.upload(batchId, 'p2.tiff', tiffs.colour);
    const res = await api.json('POST', `/api/batches/${batchId}/jobs`, { options: { enhancement: 'adaptive', pageSize: 'a4' } });
    assert.equal(res.status, 202);
    let job;
    for (let i = 0; i < 900; i += 1) {
      job = (await api.json('GET', `/api/jobs/${res.body.id}`)).body;
      if (['review', 'failed'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'review', JSON.stringify(job.error));
    const pages = (await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages;
    assert.deepEqual(pages.map((p) => p.sourceName), ['p1.tif', 'p2.tiff']);
    assert.ok(pages.every((p) => !p.error && p.strategy?.id), JSON.stringify(pages.map((p) => p.strategy)));
    for (const variant of ['before', 'after', 'original', 'processed']) {
      const img = await fetch(`${srv.base}/api/jobs/${job.id}/pages/0/image/${variant}?v=1`);
      assert.equal(img.status, 200, variant);
      assert.match(img.headers.get('content-type'), /^image\/(png|jpeg)$/, `${variant} is shown by any browser`);
    }
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, {})).status, 202);
    const done = await api.waitForJob(job.id, 120000);
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    const pdf = await PDFDocument.load((await api.download(job.id)).bytes);
    assert.equal(pdf.getPageCount(), 2);
  });
});
