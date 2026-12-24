import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildPage, PAGE_TYPES, fMeasure } from './helpers/manuscripts.js';

// The test server is started before any server module is loaded, so that it uses its own
// temporary folder (never the one of a server running on this computer).
const srv = await startTestServer();
const { enhancePage } = await import('../server/imaging/enhance/enhancePage.js');
const { histogram, otsu, luma } = await import('../server/imaging/ops.js');
const { enhancePagesStage } = await import('../server/pipeline/stages/enhancePages.js');

const otsuBinary = (gray) => {
  const t = otsu(histogram(gray));
  return gray.map((v) => (v <= t ? 1 : 0));
};
const grayOf = async (input) => {
  const { data } = await sharp(input).greyscale().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
};

let api;
let work;
const pages = {};

before(async () => {
  api = client(srv.base);
  work = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-enhance-'));
  for (const type of Object.keys(PAGE_TYPES)) pages[type] = await buildPage(type);
});
after(async () => {
  await srv.close();
  await fs.rm(work, { recursive: true, force: true });
});

describe('adaptive engine on ground-truth Tamil pages', () => {
  const results = {};
  before(async () => {
    for (const [type, page] of Object.entries(pages)) {
      const src = path.join(work, `${type}.png`);
      await fs.writeFile(src, page.png);
      const r = await enhancePage({ pageId: type, source: { type: 'image', path: src, format: 'png' }, outDir: work, strategy: 'auto' });
      const out = await grayOf(r.output.path);
      const outBin = otsuBinary(out);
      const { data: rgb } = await sharp(page.png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const srcLuma = luma(rgb, page.width, page.height);
      let diff = 0;
      for (let i = 0; i < out.length; i += 1) diff += Math.abs(out[i] - srcLuma[i]);
      results[type] = {
        r,
        before: fMeasure(otsuBinary(await grayOf(page.png)), page.truth).f,
        after: fMeasure(outBin, page.truth).f,
        weight: outBin.reduce((s, v) => s + v, 0) / page.truth.reduce((s, v) => s + v, 0),
        meanChange: diff / out.length,
      };
    }
  });

  for (const [type, spec] of Object.entries(PAGE_TYPES)) {
    if (spec.expect) {
      it(`classifies "${type}" as ${spec.expect}`, () => {
        assert.equal(results[type].r.classification.category, spec.expect, results[type].r.classification.reasons.join(' '));
      });
    }
    it(`"${type}": readability does not get worse and stroke weight is preserved`, () => {
      const x = results[type];
      assert.ok(x.after >= x.before - 0.003, `F ${x.before.toFixed(3)} → ${x.after.toFixed(3)}`);
      assert.ok(x.weight > 0.95 && x.weight < (type === 'low-res' ? 1.1 : 1.05), `weight ${x.weight.toFixed(2)}`);
    });
  }

  it('leaves clean black & white pages unchanged', () => {
    const x = results['clean-bw'];
    assert.equal(x.r.strategy.label, 'Minimal Enhancement');
    assert.ok(x.meanChange < 0.5, `mean change ${x.meanChange}`);
  });

  it('recovers faded and unevenly lit pages substantially', () => {
    assert.ok(results['faded-partial'].after - results['faded-partial'].before > 0.05);
    assert.ok(results.uneven.after - results.uneven.before > 0.5);
  });

  it('keeps full resolution (no downscaling)', () => {
    for (const [type, x] of Object.entries(results)) {
      assert.equal(x.r.width, pages[type].width);
      assert.equal(x.r.height, pages[type].height);
    }
  });

  it('never makes low-resolution pages hard black & white', () => {
    assert.equal(results['low-res'].r.strategy.bw, false);
  });

  it('records each candidate the quality guard evaluated', () => {
    const attempts = results.pale.r.attempts;
    assert.ok(attempts.length >= 2);
    assert.equal(attempts.filter((a) => a.chosen).length, 1);
  });
});

describe('adaptive processing through the API', () => {
  let batchId;
  let job;
  let pageList;
  const order = ['clean-bw', 'pale', 'yellow-aged', 'uneven'];

  before(async () => {
    batchId = await api.createBatch();
    for (const type of order) {
      const up = await api.upload(batchId, `${type}.png`, pages[type].png);
      assert.equal(up.status, 201);
    }
    const res = await api.json('POST', `/api/batches/${batchId}/jobs`, { options: { enhancement: 'adaptive', pageSize: 'original' } });
    assert.equal(res.status, 202);
    job = await waitFor(res.body.id, ['review', 'failed']);
    assert.equal(job.status, 'review', JSON.stringify(job.error));
    pageList = (await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages;
  });

  async function waitFor(jobId, statuses) {
    for (let i = 0; i < 600; i += 1) {
      const { body } = await api.json('GET', `/api/jobs/${jobId}`);
      if (statuses.includes(body.status)) return body;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('timeout');
  }

  it('stops for review with one record per page, in upload order', () => {
    assert.equal(job.mode, 'adaptive');
    assert.equal(pageList.length, 4);
    assert.deepEqual(pageList.map((p) => p.sourceName), order.map((t) => `${t}.png`));
  });

  it('applies different strategies to different pages of one document', () => {
    const labels = pageList.map((p) => p.strategy.label);
    assert.deepEqual(labels, ['Minimal Enhancement', 'Faded Text Enhancement', 'Aged Paper Correction', 'Uneven Illumination Correction']);
    assert.equal(new Set(job.strategySummary.map((s) => s.label)).size, 4);
  });

  it('serves before/after previews, thumbnails and full-resolution images', async () => {
    for (const variant of ['before', 'after', 'thumb', 'original', 'processed']) {
      const res = await fetch(`${srv.base}/api/jobs/${job.id}/pages/1/image/${variant}?v=1`);
      assert.equal(res.status, 200, variant);
      assert.match(res.headers.get('content-type'), /^image\//);
      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      if (variant === 'processed' || variant === 'original') assert.equal(meta.width, pages.pale.width);
    }
  });

  it('lets the user override one page and re-processes only that page', async () => {
    const res = await api.json('POST', `/api/jobs/${job.id}/pages/1/strategy`, { strategy: 'original' });
    assert.equal(res.status, 200);
    assert.equal(res.body.page.strategy.id, 'original');
    assert.equal(res.body.page.version, 2);
    const res2 = await api.json('POST', `/api/jobs/${job.id}/pages/2/strategy`, { strategy: 'grayscale' });
    assert.equal(res2.body.page.strategy.categoryLabel, 'Grayscale Optimization');
    const bad = await api.json('POST', `/api/jobs/${job.id}/pages/2/strategy`, { strategy: 'sepia' });
    assert.equal(bad.status, 400);
  });

  it('builds one downloadable PDF with pages in order and original sizes', async () => {
    const res = await api.json('POST', `/api/jobs/${job.id}/build`, {});
    assert.equal(res.status, 202);
    const done = await waitFor(job.id, ['completed', 'review']);
    assert.equal(done.status, 'completed', JSON.stringify(done.buildError));
    const dl = await api.download(job.id);
    assert.equal(dl.status, 200);
    const pdf = await PDFDocument.load(dl.bytes);
    assert.equal(pdf.getPageCount(), 4);
    // 1749×2481 px at 300 DPI (no DPI in the PNGs) = A5 in points.
    for (const p of pdf.getPages()) {
      assert.ok(Math.abs(p.getWidth() - 419.76) < 1 && Math.abs(p.getHeight() - 595.44) < 1, `${p.getWidth()}×${p.getHeight()}`);
    }
  });

  it('refuses to build after the uploaded files changed', async () => {
    const list = (await api.json('GET', `/api/batches/${batchId}`)).body.files;
    await api.json('DELETE', `/api/batches/${batchId}/files/${list[0].id}`);
    const res = await api.json('POST', `/api/jobs/${job.id}/build`, {});
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'STALE_JOB');
  });

  it('rejects unknown enhancement modes', async () => {
    const b = await api.createBatch();
    await api.upload(b, 'a.png', pages['clean-bw'].png);
    const res = await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'magic' } });
    assert.equal(res.status, 400);
  });
});

describe('adaptive processing of an uploaded PDF', () => {
  it('classifies each PDF page independently and keeps the page size', async () => {
    const doc = await PDFDocument.create();
    for (const type of ['clean-bw', 'pale', 'dark']) {
      const png = await doc.embedPng(pages[type].png);
      const page = doc.addPage([419.76, 595.44]);
      page.drawImage(png, { x: 0, y: 0, width: 419.76, height: 595.44 });
    }
    const pdfBytes = Buffer.from(await doc.save());
    const b = await api.createBatch();
    assert.equal((await api.upload(b, 'scan.pdf', pdfBytes)).status, 201);
    const start = await api.json('POST', `/api/batches/${b}/jobs`, { options: { enhancement: 'adaptive' } });
    let job;
    for (let i = 0; i < 600; i += 1) {
      job = (await api.json('GET', `/api/jobs/${start.body.id}`)).body;
      if (job.status === 'review' || job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'review', JSON.stringify(job.error));
    const list = (await api.json('GET', `/api/jobs/${job.id}/pages`)).body.pages;
    assert.deepEqual(list.map((p) => p.condition.category), ['minimal', 'faded', 'exposure']);
    assert.deepEqual(list.map((p) => p.sourcePage), [1, 2, 3]);
    assert.ok(Math.abs(list[0].width - 1749) <= 2, `rendered at native resolution: ${list[0].width}`);

    // "Original" for a PDF page copies the vector page unchanged.
    await api.json('POST', `/api/jobs/${job.id}/pages/0/strategy`, { strategy: 'original' });
    await api.json('POST', `/api/jobs/${job.id}/build`, {});
    for (let i = 0; i < 600; i += 1) {
      job = (await api.json('GET', `/api/jobs/${job.id}`)).body;
      if (job.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const pdf = await PDFDocument.load((await api.download(job.id)).bytes);
    assert.equal(pdf.getPageCount(), 3);
    for (const p of pdf.getPages()) assert.ok(Math.abs(p.getWidth() - 419.76) < 0.5 && Math.abs(p.getHeight() - 595.44) < 0.5);
  });
});

describe('per-page error handling', () => {
  it('keeps the original when one page cannot be processed and continues with the rest', async () => {
    const good = path.join(work, 'good.png');
    await fs.writeFile(good, pages['clean-bw'].png);
    const ctx = {
      workDir: work,
      pages: [],
      pageTasks: [
        { index: 0, pageId: 'x0', sourceFileId: 'a', sourceName: 'missing.png', sourcePage: null, source: { type: 'image', path: path.join(work, 'missing.png'), format: 'png' } },
        { index: 1, pageId: 'x1', sourceFileId: 'b', sourceName: 'good.png', sourcePage: null, source: { type: 'image', path: good, format: 'png' } },
      ],
      reportProgress: () => {},
      throwIfCancelled: () => {},
      isCancelled: () => false,
    };
    await enhancePagesStage.run(ctx);
    assert.match(ctx.pages[0].error, /could not be processed/);
    assert.equal(ctx.pages[0].strategy.id, 'original');
    assert.equal(ctx.pages[1].error, null);
    assert.equal(ctx.pages[1].strategy.label, 'Minimal Enhancement');
  });
});
