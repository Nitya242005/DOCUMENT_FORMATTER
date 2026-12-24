import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildFixtures } from './helpers/fixtures.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const A4 = { w: 595.28, h: 841.89 };
const near = (a, b, tol = 0.5) => Math.abs(a - b) <= tol;

let srv;
let api;
let fx;

/** Upload files, process them in the given order, and return the parsed PDF. */
async function processFiles(files, { options, order } = {}) {
  const batchId = await api.createBatch();
  const ids = [];
  for (const f of files) {
    const res = await api.upload(batchId, f.name, f.bytes, f.relativePath);
    assert.equal(res.status, 201, `upload ${f.name}: ${JSON.stringify(res.body)}`);
    ids.push(res.body.file.id);
  }
  const jobRes = await api.json('POST', `/api/batches/${batchId}/jobs`, { order: order ? order(ids) : ids, options });
  assert.equal(jobRes.status, 202, JSON.stringify(jobRes.body));
  const job = await api.waitForJob(jobRes.body.id);
  assert.equal(job.status, 'completed', JSON.stringify(job.error));
  const dl = await api.download(job.id);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  const pdf = await PDFDocument.load(dl.bytes);
  return { batchId, ids, job, dl, pdf, sizes: pdf.getPages().map((p) => p.getSize()) };
}

before(async () => {
  fx = await buildFixtures();
  srv = await startTestServer();
  api = client(srv.base);
});
after(async () => srv.close());

describe('service', () => {
  it('reports health and client config', async () => {
    assert.deepEqual((await api.json('GET', '/api/health')).body, { status: 'ok' });
    const cfg = (await api.json('GET', '/api/config')).body;
    assert.deepEqual(cfg.acceptedExtensions, ['.pdf', '.jpg', '.jpeg', '.png', '.tif', '.tiff']);
    assert.equal(cfg.limits.maxPdfBytes, undefined, 'no file-size limits');
    assert.ok(cfg.limits.maxFilesPerBatch > 0);
  });

  it('serves the web interface', async () => {
    const res = await fetch(`${srv.base}/`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /CICT Document Formatter/);
    assert.match(html, /Transform scanned manuscripts and documents into clean, print-ready PDFs\./);
  });

  it('returns JSON 404 for unknown API routes and batches', async () => {
    assert.equal((await api.json('GET', '/api/nope')).status, 404);
    const res = await api.json('GET', '/api/batches/00000000-0000-0000-0000-000000000000');
    assert.equal(res.status, 404);
    assert.match(res.body.error.message, /expired/);
  });
});

describe('direct PDF upload', () => {
  it('reports page count and returns a byte-identical copy', async () => {
    const batchId = await api.createBatch();
    const up = await api.upload(batchId, 'manuscript.pdf', fx.pdf);
    assert.equal(up.status, 201);
    assert.equal(up.body.file.kind, 'pdf');
    assert.equal(up.body.file.pages, 3);

    const job = (await api.json('POST', `/api/batches/${batchId}/jobs`, {})).body;
    const done = await api.waitForJob(job.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.output.pages, 3);
    assert.equal(done.output.fileName, 'manuscript_formatted.pdf');

    const dl = await api.download(job.id);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="manuscript_formatted\.pdf"/);
    assert.equal(sha(dl.bytes), sha(fx.pdf), 'output must be unchanged');
    assert.equal((await PDFDocument.load(dl.bytes)).getPageCount(), 3);
  });
});

describe('image to PDF', () => {
  it('converts a single image to a one-page A4 PDF', async () => {
    const { sizes, job } = await processFiles([{ name: 'leaf.jpg', bytes: fx.portraitJpg }]);
    assert.equal(sizes.length, 1);
    assert.ok(near(sizes[0].width, A4.w) && near(sizes[0].height, A4.h));
    assert.equal(job.output.fileName, 'leaf_formatted.pdf');
  });

  it('combines multiple images, one per page, in upload order, with matching orientation', async () => {
    const { sizes } = await processFiles([
      { name: 'p1.jpg', bytes: fx.portraitJpg },
      { name: 'p2.png', bytes: fx.landscapePng },
      { name: 'p3.png', bytes: fx.portraitPng },
      { name: 'p4.jpg', bytes: fx.landscapeJpg },
    ]);
    const orientations = sizes.map((s) => (s.width > s.height ? 'landscape' : 'portrait'));
    assert.deepEqual(orientations, ['portrait', 'landscape', 'portrait', 'landscape']);
    assert.ok(near(sizes[1].width, A4.h) && near(sizes[1].height, A4.w), 'landscape page is A4 rotated');
  });

  it('respects a custom order', async () => {
    const { sizes } = await processFiles(
      [{ name: 'a.jpg', bytes: fx.portraitJpg }, { name: 'b.png', bytes: fx.landscapePng }, { name: 'c.png', bytes: fx.portraitPng }],
      { order: (ids) => [ids[1], ids[2], ids[0]] },
    );
    assert.deepEqual(sizes.map((s) => s.width > s.height), [true, false, false]);
  });

  it('uses the image aspect ratio exactly with "original" page size', async () => {
    const { sizes } = await processFiles(
      [{ name: 'a.jpg', bytes: fx.portraitJpg }, { name: 'b.png', bytes: fx.landscapePng }],
      { options: { pageSize: 'original' } },
    );
    // 600x900 px at 300 DPI = 144x216 pt; 1200x800 px at 300 DPI = 288x192 pt
    assert.ok(near(sizes[0].width, 144) && near(sizes[0].height, 216));
    assert.ok(near(sizes[1].width, 288) && near(sizes[1].height, 192));
  });

  it('applies EXIF rotation and handles CMYK JPEGs', async () => {
    const { sizes, batchId } = await processFiles([
      { name: 'rotated.jpg', bytes: fx.exifRotatedJpg },
      { name: 'cmyk.jpg', bytes: fx.cmykJpg },
    ], { options: { pageSize: 'original' } });
    assert.ok(sizes[0].height > sizes[0].width, 'EXIF-rotated landscape becomes portrait');
    assert.ok(near(sizes[0].width, 144) && near(sizes[0].height, 216));
    assert.ok(sizes[1].height > sizes[1].width);
    const batch = (await api.json('GET', `/api/batches/${batchId}`)).body;
    assert.equal(batch.files[0].orientation, 'portrait');
  });

  it('handles folder uploads (relative paths) and names the PDF after the folder', async () => {
    const files = ['page-1.jpg', 'page-2.png', 'page-10.jpg'].map((n, i) => ({
      name: n,
      bytes: [fx.portraitJpg, fx.landscapePng, fx.landscapeJpg][i],
      relativePath: `Palm Leaf Set/${n}`,
    }));
    const { job, batchId } = await processFiles(files);
    assert.equal(job.output.fileName, 'Palm Leaf Set_formatted.pdf');
    assert.equal(job.output.pages, 3);
    const batch = (await api.json('GET', `/api/batches/${batchId}`)).body;
    assert.equal(batch.files[0].relativePath, 'Palm Leaf Set/page-1.jpg');
  });

  it('keeps Tamil file names intact', async () => {
    const batchId = await api.createBatch();
    const up = await api.upload(batchId, 'ஓலைச்சுவடி-1.jpg', fx.portraitJpg);
    assert.equal(up.status, 201);
    assert.equal(up.body.file.name, 'ஓலைச்சுவடி-1.jpg');
    const job = (await api.json('POST', `/api/batches/${batchId}/jobs`, {})).body;
    await api.waitForJob(job.id);
    const dl = await api.download(job.id);
    assert.match(dl.headers.get('content-disposition'), /filename\*=UTF-8''%E0%AE%93/);
  });

  it('accepts very large images (no size or pixel limits)', async () => {
    const sharp = (await import('sharp')).default;
    // 20000x16000 = 320 megapixels, above sharp's default safety limit
    const big = await sharp({ create: { width: 20000, height: 16000, channels: 3, background: '#f0e6d2' }, limitInputPixels: false }).jpeg({ quality: 60 }).toBuffer();
    const { sizes } = await processFiles([{ name: 'huge-scan.jpg', bytes: big }]);
    assert.equal(sizes.length, 1);
    assert.ok(sizes[0].width > sizes[0].height, 'landscape page');
  });

  it('serves thumbnails for images', async () => {
    const batchId = await api.createBatch();
    const up = await api.upload(batchId, 'leaf.png', fx.landscapePng);
    const res = await fetch(`${srv.base}/api/batches/${batchId}/files/${up.body.file.id}/thumbnail`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });
});

describe('validation', () => {
  let batchId;
  before(async () => { batchId = await api.createBatch(); });

  const expectRejected = async (name, bytes, status, code, pattern) => {
    const res = await api.upload(batchId, name, bytes);
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.error.code, code);
    if (pattern) assert.match(res.body.error.message, pattern);
  };

  it('rejects unsupported extensions', () => expectRejected('notes.txt', fx.textFile, 415, 'UNSUPPORTED_FORMAT', /Only PDF, JPG, JPEG and PNG/));
  it('rejects files whose content does not match the extension', () => expectRejected('fake.jpg', fx.textFile, 415, 'UNSUPPORTED_FORMAT', /do not match/));
  it('rejects a PDF renamed as an image', () => expectRejected('sneaky.png', fx.pdf, 415, 'UNSUPPORTED_FORMAT', /actually a PDF/));
  it('rejects empty files', () => expectRejected('empty.png', fx.empty, 400, 'EMPTY_FILE', /empty/));
  it('rejects corrupted PDFs', () => expectRejected('broken.pdf', fx.corruptedPdf, 422, 'CORRUPTED_PDF', /corrupted|damaged|pages/));
  it('rejects truncated images', () => expectRejected('half.jpg', fx.truncatedJpg, 422, 'CORRUPTED_IMAGE'));
  it('accepts a PNG saved with a .jpg extension', async () => {
    const res = await api.upload(batchId, 'mislabelled.jpg', fx.portraitPng);
    assert.equal(res.status, 201);
    assert.equal(res.body.file.type, 'png');
  });
  it('rejects uploads with no file', async () => {
    const form = new FormData();
    form.append('fileName', 'x.png');
    const res = await fetch(`${srv.base}/api/batches/${batchId}/files`, { method: 'POST', body: form });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'NO_FILE');
  });

  it('rejects duplicate content even under a different name', async () => {
    const b = await api.createBatch();
    assert.equal((await api.upload(b, 'one.jpg', fx.portraitJpg)).status, 201);
    const dup = await api.upload(b, 'copy-of-one.jpg', fx.portraitJpg);
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'DUPLICATE_FILE');
    assert.match(dup.body.error.message, /identical to "one\.jpg"/);
  });

  it('does not mix a PDF with images', async () => {
    const b1 = await api.createBatch();
    await api.upload(b1, 'doc.pdf', fx.pdf);
    const r1 = await api.upload(b1, 'img.jpg', fx.portraitJpg);
    assert.equal(r1.status, 409);
    assert.equal(r1.body.error.code, 'MIXED_INPUT');

    const b2 = await api.createBatch();
    await api.upload(b2, 'img.jpg', fx.portraitJpg);
    const r2 = await api.upload(b2, 'doc.pdf', fx.pdf);
    assert.equal(r2.status, 409);
    assert.equal(r2.body.error.code, 'MIXED_INPUT');
  });

  it('refuses to process an empty upload', async () => {
    const b = await api.createBatch();
    const res = await api.json('POST', `/api/batches/${b}/jobs`, {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'EMPTY_UPLOAD');
  });

  it('rejects invalid order and options', async () => {
    const b = await api.createBatch();
    const { body } = await api.upload(b, 'a.jpg', fx.portraitJpg);
    const id = body.file.id;
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { order: [id, id] })).body.error.code, 'INVALID_ORDER');
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { order: ['nope'] })).body.error.code, 'INVALID_ORDER');
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { options: { pageSize: 'A0' } })).body.error.code, 'INVALID_OPTIONS');
  });

  it('rejects malformed JSON', async () => {
    const b = await api.createBatch();
    const res = await fetch(`${srv.base}/api/batches/${b}/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 400);
  });
});

describe('file management and workflow', () => {
  it('removes individual files and updates totals', async () => {
    const b = await api.createBatch();
    const a = (await api.upload(b, 'a.jpg', fx.portraitJpg)).body.file;
    await api.upload(b, 'b.png', fx.landscapePng);
    const res = await api.json('DELETE', `/api/batches/${b}/files/${a.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.fileCount, 1);
    assert.equal(res.body.totalPages, 1);
    assert.equal(res.body.files[0].name, 'b.png');
  });

  it('resets a batch and deletes its files', async () => {
    const b = await api.createBatch();
    await api.upload(b, 'a.jpg', fx.portraitJpg);
    assert.equal((await api.json('DELETE', `/api/batches/${b}`)).status, 204);
    assert.equal((await api.json('GET', `/api/batches/${b}`)).status, 404);
  });

  it('prevents repeated submissions while processing', async () => {
    const b = await api.createBatch();
    const imgs = [fx.portraitJpg, fx.landscapePng, fx.portraitPng, fx.landscapeJpg, fx.exifRotatedJpg, fx.cmykJpg];
    for (const [i, bytes] of imgs.entries()) await api.upload(b, `p${i}.${bytes[0] === 0x89 ? 'png' : 'jpg'}`, bytes);
    const [first, second] = await Promise.all([
      api.json('POST', `/api/batches/${b}/jobs`, {}),
      api.json('POST', `/api/batches/${b}/jobs`, {}),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [202, 409]);
    const rejected = first.status === 409 ? first : second;
    assert.equal(rejected.body.error.code, 'ALREADY_PROCESSING');
    const accepted = first.status === 202 ? first : second;
    assert.equal((await api.waitForJob(accepted.body.id)).status, 'completed');
  });

  it('cleans up the generated PDF after download', async () => {
    const { job, dl } = await processFiles([{ name: 'a.jpg', bytes: fx.portraitJpg }]);
    assert.ok(dl.bytes.length > 0);
    assert.equal((await api.download(job.id)).status, 200, 'retry allowed during grace period');
    await new Promise((r) => setTimeout(r, 1100));
    await srv.store.sweep();
    const after = await api.download(job.id);
    assert.equal(after.status, 410);
    const status = (await api.json('GET', `/api/jobs/${job.id}`)).body;
    assert.equal(status.output, null);
    assert.equal(status.outputExpired, true);
  });

  it('expires idle batches', async () => {
    const b = await api.createBatch();
    await api.upload(b, 'a.jpg', fx.portraitJpg);
    await srv.store.sweep(Date.now() + 24 * 3600 * 1000);
    assert.equal((await api.json('GET', `/api/batches/${b}`)).status, 404);
  });
});

describe('website URL validation', () => {
  const check = (url) => api.json('POST', '/api/url/validate', { url });

  it('accepts and normalises public URLs', async () => {
    const res = await check('www.example.org/manuscripts#top');
    assert.equal(res.status, 200);
    assert.equal(res.body.valid, true);
    assert.equal(res.body.normalizedUrl, 'https://www.example.org/manuscripts');
  });

  for (const [url, why] of [
    ['', 'empty'],
    ['ftp://example.org', 'non-http'],
    ['http://localhost:3000', 'localhost'],
    ['http://192.168.1.10/docs', 'private IP'],
    ['http://user:pass@example.org', 'credentials'],
    ['not a url', 'garbage'],
    ['http://intranet', 'no TLD'],
  ]) {
    it(`rejects ${why}`, async () => {
      const res = await check(url);
      assert.equal(res.status, 422);
      assert.equal(res.body.valid, false);
      assert.ok(res.body.message.length > 0);
    });
  }
});
