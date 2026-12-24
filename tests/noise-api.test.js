import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildNoisePage, scoreNoise } from './helpers/noisePages.js';

let srv;
let api;
const pages = {};
const KINDS = ['isolated-dots', 'grain', 'clean'];

before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  for (const k of KINDS) pages[k] = await buildNoisePage(k);
});
after(() => srv.close());

async function waitFor(jobId, statuses) {
  for (let i = 0; i < 600; i += 1) {
    const { body } = await api.json('GET', `/api/jobs/${jobId}`);
    if (statuses.includes(body.status)) return body;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout');
}
async function analyse(options, files) {
  const b = await api.createBatch();
  for (const [name, bytes] of files) assert.equal((await api.upload(b, name, bytes)).status, 201);
  const res = await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'adaptive', pageSize: 'original', ...options } });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const job = await waitFor(res.body.id, ['review', 'failed']);
  assert.equal(job.status, 'review', JSON.stringify(job.error));
  return { job, list: (await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages };
}
const image = async (jobId, index, variant) => {
  const res = await fetch(`${srv.base}/api/jobs/${jobId}/pages/${index}/image/${variant}`);
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
};
const gray = async (bytes) => new Uint8Array(await sharp(bytes).toColourspace('b-w').raw().toBuffer());

describe('noise removal through the API', () => {
  let job;
  let list;
  before(async () => { ({ job, list } = await analyse({}, KINDS.map((k) => [`${k}.png`, pages[k].png]))); });

  it('is on by default and explains the method chosen for each page', () => {
    assert.equal(job.noiseRemoved, 2);
    assert.deepEqual(list.map((p) => p.noiseRemoval), [true, true, true]);
    assert.deepEqual(list.map((p) => p.noise.method.id), ['selective', 'combined', 'none']);
    for (const p of list) assert.ok(p.noise.method.reason.length > 10 && p.noise.summary.length > 10);
    assert.deepEqual(list.map((p) => p.hasEnhanced), [true, true, false]);
    assert.equal(list[0].hasNoiseRegions, true);
  });

  it('serves the page before and after noise removal at full size, and the overlay', async () => {
    for (const [i, kind] of KINDS.entries()) {
      const enhanced = await image(job.id, i, 'enhanced-full');
      const final = await image(job.id, i, 'processed');
      const meta = await sharp(final.bytes).metadata();
      assert.deepEqual([meta.width, meta.height], [pages[kind].width, pages[kind].height]);
      const s = scoreNoise(pages[kind], await gray(enhanced.bytes), await gray(final.bytes));
      assert.equal(s.smallKept, s.smallMarks, kind);
      assert.ok(s.strokesKept >= 0.999, kind);
    }
    assert.equal((await image(job.id, 0, 'enhanced')).status, 200);
    assert.equal((await sharp((await image(job.id, 0, 'noise-regions')).bytes).metadata()).hasAlpha, true);
    // Nothing was removed from the clean page: "before noise removal" is the final page.
    assert.deepEqual((await image(job.id, 2, 'enhanced')).bytes, (await image(job.id, 2, 'after')).bytes);
  });

  it('can be switched off and on for one page, independently of edge cleaning', async () => {
    const url = `/api/jobs/${job.id}/pages/0/strategy`;
    const before = await gray((await image(job.id, 0, 'enhanced-full')).bytes);
    const off = await api.json('POST', url, { noiseRemoval: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.page.noiseRemoval, false);
    assert.equal(off.body.page.edgeCleaning, true);
    assert.equal(off.body.page.noise.enabled, false);
    assert.equal(off.body.job.noiseRemoved, 1);
    assert.equal((await image(job.id, 0, 'noise-regions')).status, 404);
    assert.deepEqual(await gray((await image(job.id, 0, 'processed')).bytes), before, 'the enhanced page is used as it is');
    // Other choices leave the switch where the user put it.
    assert.equal((await api.json('POST', url, { edgeCleaning: false })).body.page.noiseRemoval, false);
    await api.json('POST', url, { edgeCleaning: true });
    const on = await api.json('POST', url, { noiseRemoval: true });
    assert.equal(on.body.page.noise.applied, true);
    assert.equal((await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages[1].version, 1, 'other pages are not re-processed');
  });

  it('"Original" uses the uploaded page, without noise removal', async () => {
    const url = `/api/jobs/${job.id}/pages/1/strategy`;
    const res = await api.json('POST', url, { strategy: 'original' });
    assert.equal(res.body.page.noise.applied, false);
    assert.deepEqual((await image(job.id, 1, 'processed')).bytes, pages.grain.png);
    assert.equal((await api.json('POST', url, { strategy: 'auto' })).body.page.noise.applied, true);
  });

  it('rejects invalid choices', async () => {
    const url = `/api/jobs/${job.id}/pages/0/strategy`;
    assert.equal((await api.json('POST', url, { noiseRemoval: 'no' })).status, 400);
    assert.equal((await api.json('POST', url, { noiseRemoval: true, strategy: 'nonsense' })).status, 400);
  });

  it('builds a PDF from the cleaned pages and downloads it', async () => {
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, {})).status, 202);
    const finished = await waitFor(job.id, ['completed', 'review']);
    assert.equal(finished.status, 'completed', JSON.stringify(finished.buildError));
    const dl = await api.download(job.id);
    assert.equal(dl.status, 200);
    const pdf = await PDFDocument.load(dl.bytes);
    assert.equal(pdf.getPageCount(), 3);
    for (const p of pdf.getPages()) assert.ok(Math.abs(p.getWidth() - 419.76) < 1 && Math.abs(p.getHeight() - 595.44) < 1);
  });
});

describe('PDF input and the document-wide switch', () => {
  it('removes noise from the pages of an uploaded PDF', async () => {
    const pdf = await PDFDocument.create();
    const embedded = await pdf.embedPng(pages['isolated-dots'].png);
    pdf.addPage([419.76, 595.44]).drawImage(embedded, { x: 0, y: 0, width: 419.76, height: 595.44 });
    const { list } = await analyse({}, [['scan.pdf', Buffer.from(await pdf.save())]]);
    assert.equal(list[0].sourceType, 'pdf');
    assert.equal(list[0].noise.applied, true);
    assert.equal(list[0].noise.checks.dotsKept, list[0].noise.checks.dotsBesideLetters);
  });
  it('can be switched off for the whole document', async () => {
    const { job, list } = await analyse({ noiseRemoval: false }, [['a.png', pages['isolated-dots'].png]]);
    assert.equal(job.noiseRemoved, 0);
    assert.equal(list[0].noiseRemoval, false);
    assert.equal(list[0].noise.enabled, false);
  });
  it('rejects a value that is not true or false', async () => {
    const b = await api.createBatch();
    await api.upload(b, 'a.png', pages.clean.png);
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'adaptive', noiseRemoval: 1 } })).status, 400);
  });
});
