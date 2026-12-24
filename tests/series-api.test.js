import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { PDFDocument } from 'pdf-lib';
import { startTestServer, client } from './helpers/server.js';
import { buildFixtures } from './helpers/fixtures.js';
import { makePdf } from './helpers/mockWebsite.js';

/**
 * Several PDFs uploaded together (for example the PDFs of a website ZIP): each is processed on
 * its own, one after the other, with its own result and versions, and all results come in one
 * ZIP with report.csv. PDFs and images are still never mixed.
 */
let srv;
let api;
let fx;
let pdfs;
before(async () => {
  fx = await buildFixtures();
  srv = await startTestServer();
  api = client(srv.base);
  pdfs = {
    tamil: { name: 'நூல் ஒன்று.pdf', bytes: await makePdf('Book one', { pages: 2 }) },
    second: { name: 'second.pdf', bytes: await makePdf('Book two', { pages: 3 }) },
    third: { name: 'third.pdf', bytes: await makePdf('Book three') },
  };
});
after(async () => {
  await srv.close();
});

async function uploadAll(files) {
  const batchId = await api.createBatch();
  const ids = [];
  for (const f of files) {
    const res = await api.upload(batchId, f.name, f.bytes, f.relativePath);
    assert.equal(res.status, 201, `upload ${f.name}: ${JSON.stringify(res.body)}`);
    ids.push(res.body.file.id);
  }
  return { batchId, ids };
}
async function waitSeries(id, timeoutMs = 120_000) {
  const started = Date.now();
  for (;;) {
    const { status, body } = await api.json('GET', `/api/series/${id}`);
    assert.equal(status, 200);
    if (!['processing', 'zipping'].includes(body.status)) return body;
    if (Date.now() - started > timeoutMs) throw new Error(`series timed out: ${body.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function unzip(bytes) {
  const file = path.join(os.tmpdir(), `cict-series-zip-${process.pid}-${Date.now()}.zip`);
  await fs.writeFile(file, bytes);
  try {
    return await new Promise((resolve, reject) => {
      const out = new Map();
      yauzl.open(file, { lazyEntries: true, strictFileNames: true }, (err, zip) => {
        if (err) return reject(err);
        zip.on('entry', (e) => zip.openReadStream(e, (x, s) => {
          if (x) return reject(x);
          const parts = [];
          s.on('data', (c) => parts.push(c));
          s.on('end', () => {
            out.set(e.fileName, Buffer.concat(parts));
            zip.readEntry();
          });
        }));
        zip.on('end', () => resolve(out));
        zip.readEntry();
      });
    });
  } finally {
    await fs.rm(file, { force: true });
  }
}
const getZip = async (s) => {
  const res = await fetch(srv.base + s.zip.downloadUrl);
  return { status: res.status, type: res.headers.get('content-type'), name: res.headers.get('content-disposition'), bytes: Buffer.from(await res.arrayBuffer()) };
};

describe('several PDFs, each processed on its own', () => {
  it('several PDFs can be uploaded together; images still cannot be mixed with them', async () => {
    const { batchId } = await uploadAll([pdfs.tamil, pdfs.second]);
    const mixed = await api.upload(batchId, 'img.jpg', fx.portraitJpg);
    assert.equal(mixed.status, 409);
    assert.equal(mixed.body.error.code, 'MIXED_INPUT');
    // The single-document route refuses several PDFs and names the right one.
    const res = await api.json('POST', `/api/batches/${batchId}/jobs`, {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'SEVERAL_PDFS');
    // A series of images is refused: images are combined into one PDF.
    const images = await uploadAll([{ name: 'a.jpg', bytes: fx.portraitJpg }]);
    const refused = await api.json('POST', `/api/batches/${images.batchId}/series`, {});
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, 'NOT_PDFS');
  });

  it('each PDF gets its own result, in the order given; one ZIP holds them all with report.csv', async () => {
    const { batchId, ids } = await uploadAll([pdfs.tamil, pdfs.second, pdfs.third]);
    const order = [ids[2], ids[0], ids[1]];
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order, options: { enhancement: 'none' } });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    // While it runs, the files cannot be changed and nothing else can start.
    assert.equal((await api.json('POST', `/api/batches/${batchId}/series`, { order })).status, 409);
    const s = await waitSeries(start.body.id);
    assert.equal(s.status, 'done', JSON.stringify(s));
    assert.deepEqual(s.counts, { documents: 3, completed: 3, failed: 0, cancelled: 0 });
    assert.deepEqual(s.documents.map((d) => d.name), ['third.pdf', 'நூல் ஒன்று.pdf', 'second.pdf'], 'in the order given');
    for (const d of s.documents) {
      assert.equal(d.status, 'completed');
      assert.ok(d.job.output.downloadUrl, 'each document has its own download');
      assert.equal(d.summary.lossless, true);
    }
    assert.deepEqual(s.documents.map((d) => d.summary.pages), [1, 2, 3]);

    const zip = await getZip(s);
    assert.equal(zip.status, 200);
    assert.equal(zip.type, 'application/zip');
    assert.match(zip.name, /CICT_formatted_PDFs_\d{4}-\d{2}-\d{2}\.zip/);
    const files = await unzip(zip.bytes);
    const names = [...files.keys()].map((n) => n.split('/').slice(1).join('/')).sort();
    assert.deepEqual(names, ['report.csv', 'second_formatted.pdf', 'third_formatted.pdf', 'நூல் ஒன்று_formatted.pdf']);
    // Every PDF in the ZIP is the document's own result, byte for byte, and opens with its pages.
    for (const d of s.documents) {
      const inZip = files.get([...files.keys()].find((n) => n.endsWith(`/${d.summary.fileName}`)));
      const own = Buffer.from(await (await fetch(srv.base + d.job.output.downloadUrl)).arrayBuffer());
      assert.ok(inZip.equals(own), `${d.name}: the same bytes as its own download`);
      assert.equal((await PDFDocument.load(inZip)).getPageCount(), d.summary.pages);
    }
    const report = files.get([...files.keys()].find((n) => n.endsWith('/report.csv'))).toString('utf8');
    assert.match(report, /^\ufeffDocument,Status,File in ZIP,Version,Lossless/);
    assert.match(report, /நூல் ஒன்று\.pdf,Included,நூல் ஒன்று_formatted\.pdf,.*,Yes,/);
    assert.equal(report.trim().split('\r\n').length, 4);
  });

  it('a document that fails is reported and left out of the ZIP; the others are processed', async () => {
    const { batchId, ids } = await uploadAll([pdfs.second, pdfs.third]);
    // The first file disappears from the server after upload (as if the disk lost it).
    await fs.rm(srv.store.getBatch(batchId).files.get(ids[0]).path);
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'none' } });
    const s = await waitSeries(start.body.id);
    assert.equal(s.status, 'done');
    assert.deepEqual(s.counts, { documents: 2, completed: 1, failed: 1, cancelled: 0 });
    const failed = s.documents[0];
    assert.equal(failed.status, 'failed');
    assert.ok(failed.error, 'with a reason');
    assert.equal(failed.job, null, 'nothing to download');
    const files = await unzip((await getZip(s)).bytes);
    assert.deepEqual([...files.keys()].map((n) => n.split('/').pop()).sort(), ['report.csv', 'third_formatted.pdf']);
    assert.match(files.get([...files.keys()].find((n) => n.endsWith('report.csv'))).toString('utf8'), /second\.pdf,Not included: failed,/);
  });

  it('adaptive mode: every PDF is analysed and enhanced; results below 50 MB are not compressed', async () => {
    const { batchId, ids } = await uploadAll([pdfs.tamil, pdfs.third]);
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'adaptive' } });
    assert.equal(start.status, 202);
    assert.equal(start.body.mode, 'adaptive');
    const s = await waitSeries(start.body.id, 240_000);
    assert.equal(s.status, 'done', JSON.stringify(s.documents.map((d) => d.error)));
    assert.deepEqual(s.counts, { documents: 2, completed: 2, failed: 0, cancelled: 0 });
    for (const d of s.documents) {
      assert.equal(d.job.status, 'completed');
      const job = (await api.json('GET', `/api/jobs/${d.job.id}`)).body;
      assert.equal(job.mode, 'adaptive');
      assert.equal(job.output.compression.status, 'not-needed');
    }
    const files = await unzip((await getZip(s)).bytes);
    assert.equal([...files.keys()].filter((n) => n.endsWith('.pdf')).length, 2);
  });

  it('cancel: stops after the current document; no ZIP is made', async () => {
    const { batchId, ids } = await uploadAll([pdfs.tamil, pdfs.second, pdfs.third]);
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'adaptive' } });
    const cancel = await api.json('POST', `/api/series/${start.body.id}/cancel`);
    assert.equal(cancel.status, 202);
    const s = await waitSeries(start.body.id);
    assert.equal(s.status, 'cancelled');
    assert.ok(s.counts.cancelled >= 2, JSON.stringify(s.counts));
    assert.equal(s.zip, null);
    assert.equal((await api.json('GET', `/api/series/${start.body.id}/zip`)).status, 409);
    // The batch is free again.
    const again = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'none' } });
    assert.equal(again.status, 202);
    assert.equal((await waitSeries(again.body.id)).status, 'done');
  });

  it('several documents are processed at the same time, within the limit', async () => {
    const { getSeries } = await import('../server/services/batchStore.js');
    const { batchId, ids } = await uploadAll([pdfs.tamil, pdfs.second, pdfs.third]);
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'none' } });
    const s = await waitSeries(start.body.id, 240_000);
    assert.equal(s.status, 'done');
    assert.ok(s.limits.documents >= 1 && s.limits.memoryGB > 0, JSON.stringify(s.limits));
    const docs = getSeries(start.body.id).docs;
    let most = 0;
    for (const d of docs) most = Math.max(most, docs.filter((o) => o.startedAt <= d.startedAt && o.finishedAt > d.startedAt).length);
    assert.ok(most <= s.limits.documents, `${most} ran together, limit ${s.limits.documents}`);
    if (s.limits.documents > 1) assert.ok(most > 1, 'documents should overlap when the limit allows it');
  });
});

describe('one folder of five PDFs', () => {
  it('more than 370 pages in all: full enhancement is kept, Stop works and no page files are left', async () => {
    const { getSeries } = await import('../server/services/batchStore.js');
    const five = await Promise.all([1, 2, 3, 4, 5].map(async (k) => ({ name: `Book_0${k}.pdf`, bytes: await makePdf(`Book ${k}`, { pages: 80 }) })));
    const { batchId, ids } = await uploadAll(five);
    const start = await api.json('POST', `/api/batches/${batchId}/series`, { order: ids, options: { enhancement: 'adaptive' } });
    assert.equal(start.status, 202);
    assert.equal(start.body.mode, 'adaptive', 'never lowered because of the number of pages');
    assert.equal(start.body.counts.documents, 5);
    // Let some pages be enhanced, then stop.
    for (let i = 0; i < 200 && !getSeries(start.body.id).docs.some((d) => d.status === 'processing'); i += 1) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await api.json('POST', `/api/series/${start.body.id}/cancel`)).status, 202);
    const s = await waitSeries(start.body.id);
    assert.equal(s.status, 'cancelled');
    for (const d of s.documents) if (d.job) assert.equal(d.job.mode ?? 'adaptive', 'adaptive');
    const left = (await fs.readdir(srv.tempRoot, { recursive: true })).filter((p) => /[\\/]pages$/.test(p) && s.documents.some((d) => d.job && p.includes(d.job.id)));
    assert.deepEqual(left, [], 'page files of stopped PDFs are removed');
  });
});

describe('series scheduling limits', () => {
  it('estimates memory and disk from pages and size; bigger PDFs need more', async () => {
    const { estimateDocument } = await import('../server/services/seriesRunner.js');
    const small = estimateDocument({ pages: 10, size: 5e6 }, true);
    const census = estimateDocument({ pages: 387, size: 268e6 }, true);
    assert.ok(census.memory > small.memory && census.disk > small.disk);
    assert.ok(census.memory > 2e9 && census.memory < 6e9, String(census.memory));
    assert.ok(estimateDocument({ pages: 387, size: 268e6 }, false).memory < census.memory);
  });

  it('never runs more than 3 at once automatically, and fewer on a small computer', async () => {
    const { seriesLimits } = await import('../server/services/seriesRunner.js');
    const GB = 1024 ** 3;
    assert.equal(seriesLimits({ totalMemory: 16 * GB, freeMemory: 10 * GB, cpus: 12 }).documents, 3);
    assert.equal(seriesLimits({ totalMemory: 64 * GB, freeMemory: 60 * GB, cpus: 64 }).documents, 3);
    assert.equal(seriesLimits({ totalMemory: 4 * GB, freeMemory: 1 * GB, cpus: 4 }).documents, 1);
    assert.equal(seriesLimits({ totalMemory: 8 * GB, freeMemory: 3 * GB, cpus: 2 }).documents, 1);
    assert.ok(seriesLimits({ totalMemory: 4 * GB, freeMemory: 0.5 * GB, cpus: 4 }).memory >= 1.5 * GB);
  });
});
