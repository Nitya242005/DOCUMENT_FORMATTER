import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { protectedPdf, readBack } from './helpers/watermarkPages.js';
import { A4, imagePdf, pixels } from './helpers/compressionPdfs.js';
import { comparePdfs } from '../server/compression/tasks.js';

/** Phase 7 through the web API, with documents that really are smaller and larger than 50 MB. */
const LIMIT = 50_000_000;
let srv;
let api;
let dir;
before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-compression-'));
});
after(async () => {
  await srv.close();
  await fs.rm(dir, { recursive: true, force: true });
});

let n = 0;
const save = async (bytes) => {
  n += 1;
  const file = path.join(dir, `${n}.pdf`);
  await fs.writeFile(file, bytes);
  return file;
};
async function waitFor(jobId, statuses) {
  for (let i = 0; i < 1800; i += 1) {
    const { body } = await api.json('GET', `/api/jobs/${jobId}`);
    if (statuses.includes(body.status)) return body;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout');
}
async function start(files, options) {
  const b = await api.createBatch();
  for (const [name, bytes] of files) assert.equal((await api.upload(b, name, bytes)).status, 201);
  const res = await api.json('POST', `/api/batches/${b}/jobs`, { options });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return waitFor(res.body.id, ['review', 'completed', 'failed']);
}
async function get(url) {
  const res = await fetch(srv.base + url);
  return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), bytes: Buffer.from(await res.arrayBuffer()) };
}
const direct = async (pdf, options = {}) => {
  const job = await start([['scan.pdf', pdf]], options);
  assert.equal(job.status, 'completed', JSON.stringify(job.error));
  const report = (await api.json('GET', `/api/jobs/${job.id}/compression`)).body;
  return { job, report, c: job.output.compression, bytes: (await get(job.output.downloadUrl)).bytes };
};
/** All pages of both PDFs, as a reader shows them. */
const compare = async (a, b, count, dpi) => comparePdfs({ before: await save(a), after: await save(b), pages: Array.from({ length: count }, (_, i) => i), dpi });
const sizesOf = async (pdf) => (await PDFDocument.load(pdf)).getPages().map((p) => [p.getWidth(), p.getHeight(), p.getRotation().angle]);

describe('PDFs below the limit', () => {
  it('a plain copy stays byte for byte the same', async () => {
    const pdf = await imagePdf([{ ...(await pixels({ kind: 'bw' })), as: 'rgb' }]);
    const { c, bytes } = await direct(pdf);
    assert.ok(bytes.equals(pdf));
    assert.deepEqual([c.status, c.met, c.final, c.before], ['not-needed', true, pdf.length, pdf.length]);
  });

  it('reviewed pages below the limit: not compressed, one sharp watermark, page sizes kept, report and preview', async () => {
    const png = async (options) => {
      const p = await pixels(options);
      return sharp(p.data, { raw: p }).withMetadata({ density: 150 }).png().toBuffer();
    };
    const job = await start([
      ['1.png', await png({ kind: 'bw' })],
      ['2.png', await png({ kind: 'photo' })],
      ['3.png', await png({ kind: 'grain', width: 1754, height: 1240 })],
    ], { enhancement: 'adaptive' });
    assert.equal(job.status, 'review');
    assert.equal((await api.json('GET', `/api/jobs/${job.id}/compression`)).status, 409);
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, {})).status, 202);
    await new Promise((r) => setTimeout(r, 50));
    const done = await waitFor(job.id, ['completed', 'review', 'failed']);
    assert.equal(done.status, 'completed', JSON.stringify(done.buildError));
    // Already below 50 MB: delivered as it was built, with no compression and no second version.
    const c = done.output.compression;
    assert.equal(c.status, 'not-needed');
    assert.ok(c.met && c.final === done.output.size && c.final === c.before);
    assert.deepEqual(c.versions ?? [], []);
    const { bytes } = await get(done.output.downloadUrl);
    assert.equal(bytes.length, c.final);
    assert.deepEqual((await readBack(await save(bytes))).map((hits) => hits.length), [1, 1, 1]);
    assert.deepEqual((await sizesOf(bytes)).map(([w, h]) => w > h), [false, false, true]);

    // The delivered page has the size of the page the review shows as final.
    const a = await get(`/api/jobs/${job.id}/pages/0/final?full=true`);
    const b = await get(`/api/jobs/${job.id}/pages/0/compressed?full=true`);
    assert.deepEqual([b.status, b.type], [200, 'image/png']);
    const [x, y] = await Promise.all([a, b].map((r) => sharp(r.bytes).metadata()));
    assert.deepEqual([x.width, x.height], [y.width, y.height]);
    assert.equal((await get(`/api/jobs/${job.id}/pages/9/compressed`)).status, 404);
  });
});

describe('PDFs above 50 MB', () => {
  it('black-and-white scans saved without compression: far below the limit, not one pixel changed', async () => {
    const [a, b] = await Promise.all([pixels({ kind: 'bw', width: 2480, height: 3508 }), pixels({ kind: 'bw', width: 2480, height: 3508, bottom: 'footnotes' })]);
    const pdf = await imagePdf([{ ...a, as: 'rgb', store: 'none', rotate: 90 }, { ...b, as: 'rgb', store: 'none', text: 'Text stays text' }, { ...a, as: 'rgb', store: 'none', size: [612, 792] }]);
    assert.ok(pdf.length > LIMIT);
    const { c, report, bytes } = await direct(pdf);
    assert.equal(c.status, 'lossless');
    assert.ok(bytes.length < 1_000_000 && bytes.length === c.final && c.met);
    assert.equal(c.shared, 1, 'the page that occurs twice is stored once');
    assert.deepEqual(report.pages.map((p) => [p.colour, p.method, p.dpi]), [300, 300, 319].map((dpi) => ['Black and white', 'JBIG2, every pixel exact', dpi]));
    assert.deepEqual(await sizesOf(bytes), await sizesOf(pdf));
    const r = await compare(pdf, bytes, 3, 200);
    assert.deepEqual([r.wrong, r.unread, r.worst], [[], [], { dot: 0, tone: 0, detail: 1, peak: 0 }]);
  });

  it('grainy grey scans: below the limit after the quality check; the full-quality version is offered too', async () => {
    const pages = await Promise.all([1, 2, 3, 4].map((seed) => pixels({ kind: 'grain', width: 2480, height: 3508, grain: 24, seed })));
    // Every page is different by one pixel, so that none can be shared.
    const pdf = await imagePdf(Array.from({ length: 12 }, (_, i) => {
      const data = Buffer.from(pages[i % 4].data);
      data[i] = 0;
      return { ...pages[i % 4], data };
    }));
    assert.ok(pdf.length > 1.1 * LIMIT, String(pdf.length));
    const { job, c, report, bytes } = await direct(pdf, { watermark: true });
    assert.equal(c.status, 'checked', JSON.stringify(c));
    assert.ok(bytes.length < LIMIT && bytes.length === c.final && c.met);
    assert.ok(c.lossless >= LIMIT);
    assert.ok(report.pages.filter((p) => !p.lossless).every((p) => p.check.pass && p.width === 2480 && p.height === 3508));
    assert.equal(c.lossyPages.length, report.pages.filter((p) => !p.lossless).length);
    assert.deepEqual(c.versions.map((v) => [v.id, v.recommended, v.met]), [['original', false, false], ['lossless', false, false], ['checked', true, true]]);
    const [original, lossless, checked] = c.versions;
    assert.doesNotMatch(checked.label, /lossless/i);
    const other = await get(lossless.downloadUrl);
    assert.equal(other.bytes.length, lossless.size);
    assert.match(other.name, /_lossless\.pdf/);
    const first = await get(original.downloadUrl);
    assert.equal(first.bytes.length, c.before);
    assert.match(first.name, /_original-quality\.pdf/);
    const exact = await compare(first.bytes, other.bytes, 2, 300);
    assert.deepEqual([exact.wrong, exact.worst.peak], [[], 0]);
    assert.ok(c.analysis.gap > 0 && c.analysis.largest.length === 10);
    assert.equal((await get(`/api/jobs/${job.id}/download?version=smaller`)).status, 404);
    const r = await compare(other.bytes, bytes, 12, 150);
    assert.deepEqual(r.wrong, []);
    assert.deepEqual((await readBack(await save(bytes))).map((hits) => hits.length), Array(12).fill(1));
  });

  it('pages that cannot be made smaller safely: full quality is delivered and the report says so', async () => {
    const pages = await Promise.all([1, 2, 3, 4, 5, 6].map((seed) => pixels({ kind: 'static', width: 1700, height: 2000, seed })));
    const pdf = await imagePdf(pages.map((p) => ({ ...p, size: A4 })));
    assert.ok(pdf.length > LIMIT);
    const { c, report, bytes } = await direct(pdf);
    assert.deepEqual([c.status, c.met, c.lossyPages], ['over', false, []]);
    assert.ok(bytes.length >= LIMIT && bytes.length === c.final);
    assert.match(c.note, /full quality/);
    assert.ok(c.attempts.length === 4 && c.attempts.at(-1).refused === 6);
    assert.ok(report.pages.length === 6 && report.pages.every((p) => p.refused && p.lossless));
    const r = await compare(pdf, bytes, 6);
    assert.deepEqual([r.wrong, r.worst.dot], [[], 0]);
  });
});

describe('special PDFs', () => {
  it('fax-coded and protected PDFs keep working', async () => {
    const page = await pixels({ kind: 'bw' });
    const fax = await imagePdf([{ ...page, store: 'g4' }, { ...page, store: 'g4', size: [419.5, 595.3] }]);
    const { bytes } = await direct(fax, { watermark: true });
    assert.deepEqual(await sizesOf(bytes), await sizesOf(fax));
    const locked = protectedPdf();
    const copy = await direct(locked);
    assert.ok(copy.bytes.equals(locked));
  });

  it('no temporary files are left beside the finished PDF', async () => {
    const page = await pixels({ kind: 'grey' });
    const png = await sharp(page.data, { raw: page }).png().toBuffer();
    const job = await start([['1.png', png]], { enhancement: 'adaptive' });
    for (let i = 0; i < 2; i += 1) {
      await api.json('POST', `/api/jobs/${job.id}/build`, {});
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await waitFor(job.id, ['completed', 'review', 'failed'])).status, 'completed');
    }
    const files = (await fs.readdir(srv.tempRoot, { recursive: true })).filter((f) => f.includes(job.id) && f.endsWith('.pdf'));
    // Only the finished PDF: it is below the limit, so there is no version before compression.
    assert.deepEqual(files.map((f) => path.basename(f)).sort(), ['output.pdf']);
  });
});
