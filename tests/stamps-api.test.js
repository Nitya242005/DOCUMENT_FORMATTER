import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildStampPage, scoreStamp } from './helpers/stampPages.js';

let srv;
let api;
const pages = {};
const KINDS = ['over-text', 'black-over-page-number', 'no-stamp'];

before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  await Promise.all(KINDS.map(async (k) => { pages[k] = await buildStampPage(k); }));
});
after(() => srv.close());

async function waitFor(jobId, statuses) {
  for (let i = 0; i < 900; i += 1) {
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

describe('stamp removal through the API', () => {
  let job;
  let list;
  const change = (index, body) => api.json('POST', `/api/jobs/${job.id}/pages/${index}/strategy`, body);
  before(async () => { ({ job, list } = await analyse({}, KINDS.map((k) => [`${k}.png`, pages[k].png]))); });

  it('is on by default: removes the clear stamp, asks about the unclear one', () => {
    assert.equal(job.stampsRemoved, 1);
    assert.equal(job.stampsToReview, 1);
    assert.deepEqual(list.map((p) => p.stampRemoval), [true, true, true]);
    assert.deepEqual(list.map((p) => p.stamps.detections.map((d) => d.status)), [['removed'], ['review'], []]);
    assert.deepEqual(list.map((p) => p.hasStamped), [true, false, false]);
    assert.deepEqual(list.map((p) => p.hasStampRegions), [true, true, false]);
    for (const d of list.flatMap((p) => p.stamps.detections)) assert.ok(d.id && d.reason && d.outcome && d.bbox.length === 4 && d.confidence);
  });

  it('serves the original, the page before stamp removal, the final page and the overlay at full size', async () => {
    const variants = await Promise.all(['original', 'stamped-full', 'processed', 'stamp-regions'].map((v) => image(job.id, 0, v)));
    assert.deepEqual(variants.map((v) => v.status), [200, 200, 200, 200]);
    for (const v of variants.slice(0, 3)) {
      const m = await sharp(v.bytes).metadata();
      assert.deepEqual([m.width, m.height], [pages['over-text'].width, pages['over-text'].height]);
    }
    const s = scoreStamp(pages['over-text'], await gray(variants[1].bytes), await gray(variants[2].bytes));
    assert.ok(s.stampLeft < 0.03, `stamp left ${s.stampLeft}`);
    assert.equal(s.marksKept, s.marks);
    assert.deepEqual(variants[0].bytes, pages['over-text'].png, 'the uploaded file is untouched');
    assert.equal((await image(job.id, 2, 'stamp-regions')).status, 404);
    assert.deepEqual((await image(job.id, 2, 'stamped-full')).bytes, (await image(job.id, 2, 'processed')).bytes);
  });

  it('rejects unknown stamps and unknown actions', async () => {
    assert.equal((await change(0, { stamp: { id: 'nope', action: 'keep' } })).status, 404);
    assert.equal((await change(0, { stamp: { id: list[0].stamps.detections[0].id, action: 'erase' } })).status, 400);
    assert.equal((await change(0, { stamp: null })).status, 400);
    assert.equal((await change(0, { stampRemoval: 'yes' })).status, 400);
  });

  it('restores a removed stamp, remembers it through other changes, and removes it again', async () => {
    const { id } = list[0].stamps.detections[0];
    const kept = await change(0, { stamp: { id, action: 'keep' } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(kept.body.page.stamps.detections[0].status, 'kept');
    assert.equal(kept.body.job.stampsRemoved, 0);
    const other = await change(0, { noiseRemoval: false });
    assert.equal(other.body.page.stamps.detections[0].decision, 'keep');
    assert.equal(other.body.page.stamps.detections[0].status, 'kept');
    const again = await change(0, { stamp: { id: other.body.page.stamps.detections[0].id, action: 'auto' } });
    assert.equal(again.body.page.stamps.detections[0].status, 'removed');
    assert.equal(again.body.page.stamps.detections[0].decision, null);
  });

  it('removes a waiting stamp after approval', async () => {
    const { id } = list[1].stamps.detections[0];
    const res = await change(1, { stamp: { id, action: 'remove' } });
    assert.equal(res.body.page.stamps.detections[0].status, 'removed');
    assert.match(res.body.page.stamps.detections[0].outcome, /approved/);
    assert.equal(res.body.job.stampsToReview, 0);
  });

  it('can be switched off for one page', async () => {
    const res = await change(0, { stampRemoval: false });
    assert.equal(res.body.page.stampRemoval, false);
    assert.equal(res.body.page.stamps.enabled, false);
    assert.equal(res.body.page.hasStamped, false);
    assert.equal(res.body.page.noiseRemoval, false, 'other choices stay');
    const original = await change(0, { strategy: 'original' });
    assert.equal(original.body.page.stamps.enabled, false);
    await change(0, { strategy: 'auto', stampRemoval: true });
  });

  it('builds the PDF from the reviewed pages', async () => {
    assert.equal((await api.json('POST', `/api/jobs/${job.id}/build`, {})).status, 202);
    const done = await waitFor(job.id, ['completed', 'review']);
    assert.equal(done.status, 'completed');
    const res = await fetch(`${srv.base}${done.output.downloadUrl}`);
    assert.equal(res.status, 200);
    assert.equal((await PDFDocument.load(await res.arrayBuffer())).getPageCount(), KINDS.length);
  });

  it('can be switched off for a whole document, and checks the option', async () => {
    const off = await analyse({ stampRemoval: false }, [['a.png', pages['over-text'].png]]);
    assert.equal(off.job.stampsRemoved, 0);
    assert.equal(off.list[0].stamps.enabled, false);
    const b = await api.createBatch();
    await api.upload(b, 'a.png', pages['no-stamp'].png);
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'adaptive', stampRemoval: 1 } })).status, 400);
  });
});
