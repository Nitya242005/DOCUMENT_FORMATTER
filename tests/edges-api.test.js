import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildEdgePage, scoreCleaning } from './helpers/edgePages.js';
import { luma } from '../server/imaging/ops.js';

let srv;
let api;
const pages = {};
const KINDS = ['thick-border', 'binding', 'clean'];

before(async () => {
  srv = await startTestServer();
  api = client(srv.base);
  for (const k of KINDS) pages[k] = await buildEdgePage(k);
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
async function analyse(options, kinds = KINDS) {
  const b = await api.createBatch();
  for (const k of kinds) assert.equal((await api.upload(b, `${k}.png`, pages[k].png)).status, 201);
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
const lumaOf = async (bytes) => {
  const { data, info } = await sharp(bytes).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return luma(data, info.width, info.height);
};

describe('edge cleaning through the API', () => {
  let job;
  let list;
  before(async () => { ({ job, list } = await analyse({})); });

  it('is on by default and reports what was done on each page', () => {
    assert.equal(job.edgesCleaned, 2);
    assert.deepEqual(list.map((p) => p.edgeCleaning), [true, true, true]);
    assert.ok(list[0].edges.operations.some((o) => o.type === 'dark-border'));
    assert.ok(list[1].edges.operations.some((o) => o.type === 'binding-shadow' && o.place === 'left'));
    assert.equal(list[2].edges.applied, false);
    assert.deepEqual(list.map((p) => p.hasCleaned), [true, true, false]);
  });

  it('gives a final page without borders or shadows, with all its text and its exact size', async () => {
    for (const [i, kind] of KINDS.entries()) {
      const { bytes } = await image(job.id, i, 'processed');
      const meta = await sharp(bytes).metadata();
      assert.deepEqual([meta.width, meta.height], [pages[kind].width, pages[kind].height]);
      const s = scoreCleaning(pages[kind], await lumaOf(bytes));
      assert.ok(s.artefactLeft <= 0.02 && s.shadeLeft <= 6, `${kind}: ${JSON.stringify(s)}`);
      assert.ok(s.textKept >= 0.95, `${kind}: text kept ${s.textKept}`);
    }
  });

  it('serves the cleaned page and the overlay of detected regions', async () => {
    for (const v of ['cleaned', 'cleaned-full', 'regions']) assert.equal((await image(job.id, 0, v)).status, 200, v);
    assert.equal((await sharp((await image(job.id, 0, 'cleaned-full')).bytes).metadata()).width, pages['thick-border'].width);
    assert.equal((await sharp((await image(job.id, 0, 'regions')).bytes).metadata()).hasAlpha, true);
    // Nothing changed on the clean page: the "cleaned" view is the original.
    assert.deepEqual((await image(job.id, 2, 'cleaned')).bytes, (await image(job.id, 2, 'before')).bytes);
  });

  it('can be switched off and on for one page, keeping the chosen strategy', async () => {
    const url = `/api/jobs/${job.id}/pages/0/strategy`;
    await api.json('POST', url, { strategy: 'grayscale' });
    const off = await api.json('POST', url, { edgeCleaning: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.page.edgeCleaning, false);
    assert.equal(off.body.page.requestedStrategy, 'grayscale');
    assert.equal(off.body.page.edges.applied, false);
    assert.equal(off.body.page.hasRegions, false);
    assert.equal((await image(job.id, 0, 'regions')).status, 404);
    const s = scoreCleaning(pages['thick-border'], await lumaOf((await image(job.id, 0, 'processed')).bytes));
    assert.ok(s.artefactLeft > 0.9, 'the border stays when cleaning is off');
    const other = (await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages[1];
    assert.equal(other.edgeCleaning, true);
    assert.equal(other.version, 1, 'other pages are not re-processed');
    // A strategy change keeps the switch where the user put it.
    assert.equal((await api.json('POST', url, { strategy: 'auto' })).body.page.edgeCleaning, false);
    const on = await api.json('POST', url, { edgeCleaning: true });
    assert.equal(on.body.page.edges.applied, true);
  });

  it('rejects invalid choices', async () => {
    const url = `/api/jobs/${job.id}/pages/0/strategy`;
    assert.equal((await api.json('POST', url, { edgeCleaning: 'no' })).status, 400);
    assert.equal((await api.json('POST', url, {})).status, 400);
  });

  it('builds a downloadable PDF from the cleaned pages at the original size', async () => {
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

describe('edge cleaning switched off for the whole document', () => {
  it('leaves every edge as it is', async () => {
    const { job, list } = await analyse({ edgeCleaning: false }, ['thick-border']);
    assert.equal(job.edgesCleaned, 0);
    assert.equal(list[0].edgeCleaning, false);
    assert.equal(list[0].edges.enabled, false);
  });
  it('rejects a value that is not true or false', async () => {
    const b = await api.createBatch();
    await api.upload(b, 'a.png', pages.clean.png);
    assert.equal((await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'adaptive', edgeCleaning: 'yes' } })).status, 400);
  });
});
