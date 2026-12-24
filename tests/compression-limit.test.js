import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { imagePdf, pixels } from './helpers/compressionPdfs.js';

/** Long documents, where sample pages decide which steps are tried. A low limit keeps the files small. */
const LIMIT = 1_000_000;
let run;
let dir;
let closePool;
before(async () => {
  process.env.MAX_OUTPUT_BYTES = String(LIMIT); // before the configuration is read
  const { compressStage } = await import('../server/pipeline/stages/compress.js');
  ({ closeEnhancerPool: closePool } = await import('../server/services/enhancer.js'));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-limit-'));
  run = async (pdf, extra = {}) => {
    const file = path.join(dir, 'document.pdf');
    await fs.writeFile(file, pdf);
    const ctx = { workDir: dir, inputs: [{ size: pdf.length }], enhancedPages: null, document: { path: file, pages: 30 }, throwIfCancelled() {}, reportProgress() {}, ...extra };
    await compressStage.run(ctx);
    return ctx.document;
  };
});
after(async () => {
  await closePool();
  await fs.rm(dir, { recursive: true, force: true });
});

const book = async (width, height) => imagePdf(await Promise.all(Array.from({ length: 30 }, (_, i) => pixels({ kind: 'grain', width, height, grain: 24, seed: i + 1 }))));

describe('compression of long documents', () => {
  it('within reach: below the limit, largest pages first, nothing changed that need not be', async () => {
    const pdf = await book(200, 283);
    assert.ok(pdf.length > LIMIT);
    const d = await run(pdf);
    const c = d.compression;
    assert.equal(c.status, 'checked', JSON.stringify(c.attempts));
    assert.ok(c.final < LIMIT && (await fs.stat(d.path)).size === c.final);
    assert.ok(c.pages.some((p) => p.lossless), 'it stopped as soon as the PDF was small enough');
    assert.deepEqual([d.versions[0].id, d.versions[0].size, d.versions.at(-1).id], ['original', pdf.length, 'checked']);
    assert.equal(d.versions.at(-1).path, d.path, 'the version below the limit is the recommended one');
    const full = d.versions.at(-2);
    assert.ok(full.id !== 'checked' && (await fs.stat(full.path)).size === full.size, 'the full quality is kept beside it');
  });

  it('far out of reach: full quality first, and the smaller version that passed the check is offered', async () => {
    const d = await run(await book(620, 877));
    const c = d.compression;
    assert.deepEqual([c.status, c.met], ['over', false]);
    assert.ok(c.attempts.some((a) => a.estimated) && c.attempts.filter((a) => a.changed > 0 && a.id !== 'lossless').length === 1, JSON.stringify(c.attempts));
    const smaller = d.versions.at(-1);
    assert.equal(smaller.id, 'checked');
    assert.ok(smaller.path !== d.path && smaller.size < 0.8 * c.final && smaller.size === (await fs.stat(smaller.path)).size);
    assert.equal(c.analysis.gap, c.final - LIMIT + 1);
    assert.deepEqual([c.analysis.realistic, c.analysis.lossyShare], [false, 0]);
    assert.ok(Math.abs(c.pages.reduce((a, p) => a + p.share, 0) - 1) < 0.01);
    assert.ok(c.pages.every((p) => p.lossless));
  });

  it('cancelling stops the work and leaves no temporary PDF', async () => {
    for (const f of await fs.readdir(dir)) await fs.rm(path.join(dir, f));
    let calls = 0;
    const cancel = Object.assign(new Error('cancelled'), { name: 'CancelledError' });
    await assert.rejects(run(await book(200, 283), { throwIfCancelled() { calls += 1; if (calls > 40) throw cancel; } }), /cancelled/);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(await fs.readdir(dir), ['document.pdf']);
  });
});
