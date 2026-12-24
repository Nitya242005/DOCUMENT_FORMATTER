import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { SIZES, comparePages, imageStreams, makePdf, pageImage, protectedPdf, readBack } from './helpers/watermarkPages.js';

let srv;
let api;
let dir;
before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-watermark-'));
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
const sha = (b) => createHash('sha256').update(b).digest('hex');
async function waitFor(jobId, statuses) {
  for (let i = 0; i < 1200; i += 1) {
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
/** Direct mode: upload → finished PDF. */
async function direct(files, options) {
  const job = await start(files, options);
  assert.equal(job.status, 'completed', JSON.stringify(job.error));
  return { job, bytes: (await api.download(job.id)).bytes };
}
/** Adaptive mode: build the reviewed pages. */
async function build(job, body = {}) {
  assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, body)).status, 202);
  await new Promise((r) => setTimeout(r, 50));
  const done = await waitFor(job.id, ['completed', 'review', 'failed']);
  assert.equal(done.status, 'completed', JSON.stringify(done.buildError));
  return { job: done, bytes: (await api.download(job.id)).bytes };
}

describe('watermark on a PDF that is kept as it is', () => {
  it('every page size, rotation and visible area: exactly one watermark, upright at the bottom, everything else unchanged', async () => {
    const all = Object.values(SIZES).map((size) => ({ size, text: `Page ${size.join(' by ')}` }));
    const source = await makePdf([
      ...all,
      ...[90, 180, 270].map((rotate) => ({ size: SIZES.a4, text: 'Turned page', rotate })),
      { size: [900, 1200], text: 'Cropped page', crop: [100, 200, 500, 700] },
      { size: [900, 1200], text: 'Cropped and turned', crop: [100, 200, 500, 700], rotate: 90 },
      { size: SIZES.a4, text: 'Leaves its drawing state changed', unbalanced: true },
    ]);
    const { job, bytes } = await direct([['all.pdf', source]], { watermark: true });
    assert.deepEqual(job.output.watermark, { placed: 12, moved: [], missing: [], already: [], unchecked: [] });
    const pages = await comparePages(await save(source), await save(bytes));
    assert.equal(pages.length, 12);
    pages.forEach((p, i) => {
      assert.equal(p.found, 1, `page ${i + 1}: ${p.found} watermarks`);
      assert.ok(p.sameSize, `page ${i + 1} keeps its size`);
      assert.equal(p.outside, 0, `page ${i + 1} changed outside the watermark`);
      assert.ok(p.inside > 40 && p.inside < 140, `page ${i + 1}: visible but not dark (${p.inside})`);
      assert.ok(p.mark.level && Math.abs(p.mark.x + p.mark.width / 2 - 0.5) < 0.005 && p.mark.y < 0.08, `page ${i + 1}: ${JSON.stringify(p.mark)}`);
    });
  });

  it('page numbers stay free, page order stays, and the pages share one place', async () => {
    const source = await makePdf(Array.from({ length: 9 }, (_, i) => ({ size: SIZES.a4, text: `Chapter ${i + 1}`, footer: `${i + 1}` })));
    const { bytes } = await direct([['numbered.pdf', source]], { watermark: true });
    const pages = await comparePages(await save(source), await save(bytes));
    for (const p of pages) {
      assert.equal(p.found, 1);
      assert.equal(p.outside, 0);
      assert.ok(p.contentUnder < 5, `covers something: ${p.contentUnder}`);
    }
    assert.equal(new Set(pages.map((p) => `${p.mark.x.toFixed(4)} ${p.mark.y.toFixed(4)}`)).size, 1);
  });

  it('keeps scans of any resolution byte for byte: no new compression, no smaller images', async () => {
    const images = await Promise.all([[620, 877], [1240, 1754], [2480, 3508]].map(([width, height], i) => pageImage({ width, height, bottom: ['nothing', 'pageNumber', 'footnotes'][i] })));
    const source = await makePdf(images.map((image) => ({ size: SIZES.a4, image })));
    const { bytes } = await direct([['scans.pdf', source]], { watermark: true });
    assert.deepEqual(await imageStreams(bytes), await imageStreams(source));
    const pages = await comparePages(await save(source), await save(bytes));
    for (const p of pages) {
      assert.deepEqual([p.found, p.outside], [1, 0]);
      assert.ok(p.contentUnder < 12, `covers something: ${p.contentUnder}`);
    }
    // The text is real text in an embedded font, so it looks the same in every reader.
    const doc = await PDFDocument.load(bytes);
    assert.ok(doc.context.enumerateIndirectObjects().some(([, o]) => /\/FontFile2/.test(String(o))), 'the font is embedded');
  });

  it('a page full of a picture gets none, and the result says so', async () => {
    const source = await makePdf([{ size: SIZES.a4, text: 'First' }, { size: SIZES.a4, image: await pageImage({ bottom: 'picture' }) }]);
    const { job, bytes } = await direct([['cover.pdf', source]], { watermark: true });
    assert.deepEqual(job.output.watermark.missing, [2]);
    assert.deepEqual((await readBack(await save(bytes))).map((h) => h.length), [1, 0]);
  });

  it('switched off or not asked for: the copy is identical', async () => {
    const source = await makePdf([{ size: SIZES.a5, text: 'Exact copy' }]);
    for (const options of [{}, { watermark: false }]) {
      const { job, bytes } = await direct([['copy.pdf', source]], options);
      assert.equal(sha(bytes), sha(source));
      assert.equal(job.output.watermark, null);
    }
  });

  it('is not added twice when a finished PDF is processed again', async () => {
    const first = await direct([['a.pdf', await makePdf([{ size: SIZES.a4, text: 'Once' }])]], { watermark: true });
    const again = await direct([['b.pdf', first.bytes]], { watermark: true });
    assert.deepEqual(again.job.output.watermark.already, [1]);
    assert.deepEqual((await readBack(await save(again.bytes))).map((h) => h.length), [1]);
  });

  it('a protected PDF is refused with advice, not damaged; adaptive mode handles it', async () => {
    const failed = await start([['protected.pdf', protectedPdf()]], { watermark: true });
    assert.equal(failed.status, 'failed');
    assert.match(failed.error.message, /permission-protected.*Adaptive/s);
    const review = await start([['protected.pdf', protectedPdf()]], { enhancement: 'adaptive' });
    for (const strategy of ['auto', 'original']) {
      assert.equal((await api.json('POST', `/api/jobs/${review.id}/pages/0/strategy`, { strategy })).status, 200);
      const { bytes } = await build(review);
      const file = await save(bytes);
      assert.deepEqual((await readBack(file)).map((h) => h.length), [1], strategy);
      const { rgb } = await (await import('../server/imaging/pdfRenderer.js')).renderPdfPage(file, 0, 72);
      assert.ok(rgb.some((v) => v < 90), `${strategy}: the text of the page is still there`);
    }
  });
});

describe('watermark on images', () => {
  it('direct mode: A4, Letter and original size, portrait and landscape', async () => {
    const files = [['p.png', await pageImage({ bottom: 'pageNumber' })], ['l.png', await pageImage({ width: 1754, height: 1240 })]];
    for (const pageSize of ['a4', 'letter', 'original']) {
      const plain = await direct(files, { pageSize });
      const marked = await direct(files, { pageSize, watermark: true });
      assert.deepEqual(await imageStreams(marked.bytes), await imageStreams(plain.bytes));
      for (const p of await comparePages(await save(plain.bytes), await save(marked.bytes))) {
        assert.deepEqual([p.found, p.sameSize, p.outside], [1, true, 0], pageSize);
        assert.ok(p.contentUnder < 12, `${pageSize}: covers something: ${p.contentUnder}`);
      }
    }
  });
});

describe('watermark in the review', () => {
  let job;
  let plan;
  const KINDS = ['nothing', 'pageNumber', 'footnotes', 'picture', 'closeToEdge'];
  before(async () => {
    job = await start(await Promise.all(KINDS.map(async (bottom) => [`${bottom}.png`, await pageImage({ bottom })])), { enhancement: 'adaptive', pageSize: 'original' });
    assert.equal(job.status, 'review', JSON.stringify(job.error));
    plan = (await api.json('GET', `/api/jobs/${job.id}/watermark`)).body.pages;
  });
  const final = async (index, query = '') => {
    const res = await fetch(`${srv.base}/api/jobs/${job.id}/pages/${index}/final?${query}`);
    return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  it('is on by default, and the plan names the place and the reason for every page', () => {
    assert.equal(job.watermark, true);
    assert.equal(plan.length, KINDS.length);
    assert.ok(['usual', 'common'].includes(plan[0].status));
    assert.ok(['moved', 'common'].includes(plan[1].status) && plan[1].box.y !== plan[3].box?.y);
    assert.equal(plan[3].status, 'none');
    for (const p of plan) assert.ok(p.note && p.frame.width === 1240 && p.frame.height === 1754);
  });

  it('the picture of the final page differs from the processed page only at the planned box', async () => {
    const processed = Buffer.from(await (await fetch(`${srv.base}/api/jobs/${job.id}/pages/1/image/processed`)).arrayBuffer());
    const raw = async (b) => sharp(b).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    const [a, b, off] = await Promise.all([processed, (await final(1, 'full=true')).bytes, (await final(1, 'full=true&watermark=false')).bytes].map(raw));
    assert.deepEqual([b.info.width, b.info.height], [a.info.width, a.info.height]);
    assert.deepEqual(off.data, a.data);
    const { box } = plan[1];
    let changed = 0;
    for (let i = 0; i < a.data.length; i += 1) {
      if (a.data[i] === b.data[i]) continue;
      changed += 1;
      const x = (i % 1240) / 1240;
      const y = Math.floor(i / 1240) / 1754;
      assert.ok(x > box.x - 0.004 && x < box.x + box.width + 0.004 && y > box.y - 0.004 && y < box.y + box.height + 0.004, `changed at ${x}, ${y}`);
    }
    assert.ok(changed > 300);
  });

  it('the PDF has the watermark exactly where the preview showed it', async () => {
    const marked = await build(job);
    assert.deepEqual(marked.job.output.watermark.missing, [4]);
    const hits = await readBack(await save(marked.bytes));
    hits.forEach((h, i) => {
      assert.equal(h.length, plan[i].box ? 1 : 0, `page ${i + 1}`);
      if (!plan[i].box) return;
      assert.ok(Math.abs(h[0].x - plan[i].box.x) < 0.001 && Math.abs(1 - h[0].y - plan[i].box.y - plan[i].box.height) < 0.001);
    });
    const plain = await build(job, { watermark: false });
    assert.equal(plain.job.output.watermark, null);
    assert.deepEqual((await readBack(await save(plain.bytes))).map((h) => h.length), [0, 0, 0, 0, 0]);
    assert.deepEqual(await imageStreams(marked.bytes), await imageStreams(plain.bytes), 'the page images are the same with and without it');
    for (const p of await comparePages(await save(plain.bytes), await save(marked.bytes))) assert.ok(p.outside === 0 && p.contentUnder < 14, JSON.stringify(p));
  });

  it('a full page gets it only on request, and the finished PDF is then out of date', async () => {
    await build(job, { watermark: true });
    const res = await api.json('POST', `/api/jobs/${job.id}/pages/3/watermark`, { place: 'anyway' });
    assert.equal(res.status, 200);
    assert.equal(res.body.job.status, 'review');
    assert.equal(res.body.job.output, null);
    const { bytes } = await build(job);
    assert.deepEqual((await readBack(await save(bytes))).map((h) => h.length), [1, 1, 1, 1, 1]);
    // The choice survives re-processing of the page.
    const again = await api.json('POST', `/api/jobs/${job.id}/pages/3/strategy`, { strategy: 'original' });
    assert.equal(again.body.page.watermarkAnyway, true);
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/pages/3/watermark`, { place: 'auto' })).body.page.watermarkAnyway, false);
  });

  it('A4 sheets: the preview has the margins of the PDF page', async () => {
    const { body } = await api.json('GET', `/api/jobs/${job.id}/watermark?pageSize=letter`);
    assert.deepEqual(body.pages[0].pageMm, [216, 279]);
    const m = await sharp((await final(0, 'pageSize=letter&full=true')).bytes).metadata();
    assert.deepEqual([m.width, m.height], [body.pages[0].frame.width, body.pages[0].frame.height]);
  });

  it('rejects bad input', async () => {
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/pages/0/watermark`, { place: 'top' })).status, 400);
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/pages/99/watermark`, { place: 'auto' })).status, 404);
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, { watermark: 'yes' })).status, 400);
    assert.equal((await api.json('GET', `/api/jobs/${job.id}/watermark?pageSize=A0`)).status, 400);
    assert.equal((await final(99)).status, 404);
  });
});
