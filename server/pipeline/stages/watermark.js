import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { getEnhancerPool } from '../../services/enhancer.js';
import { watermarkOn } from '../options.js';
import { choosePlaces } from '../../watermark/layout.js';
import { drawWatermark, isolateContent, isWatermarked, prepareWatermark, visiblePage } from '../../watermark/apply.js';
import { spaceOf } from '../../watermark/pages.js';

const load = async (file) => PDFDocument.load(await fs.readFile(file), { ignoreEncryption: true, updateMetadata: false });
const userError = (message) => Object.assign(new Error(message), { userFacing: true });
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** Read the free space of the pages from the PDF itself, on the worker threads. */
async function readSpaces(ctx, file, pages) {
  const pool = getEnhancerPool();
  const size = Math.min(50, Math.max(1, Math.ceil(pages.length / pool.size)));
  const chunks = [];
  for (let i = 0; i < pages.length; i += size) chunks.push(pages.slice(i, i + size));
  const found = new Map();
  await Promise.all(chunks.map(async (chunk) => {
    const spaces = await pool.run({ kind: 'pdf-free-space', path: file, pages: chunk });
    chunk.forEach((page, k) => found.set(page, spaces[k]));
    ctx.throwIfCancelled();
    ctx.reportProgress(found.size, 2 * pages.length, `Checking the free space on page ${found.size} of ${pages.length}`);
  }));
  return found;
}

/** Exactly one watermark at the planned place, level and of the planned size. */
const isRight = (hits, want) => hits.filter((h) => h.level && Math.abs(h.x - want.x) < 0.004 && Math.abs(h.y - want.y) < 0.004 && Math.abs(h.width - want.width) < 0.01).length === 1;

/**
 * Phase 6: write "Classical Tamil Digital Library @CICT Chennai" at the bottom of every page of
 * the finished PDF. Works on the document, so the page images and the text of the PDF
 * are carried over as they are: nothing is rendered or compressed again.
 */
export const watermarkStage = {
  id: 'watermark',
  label: 'Adding the watermark',
  isEnabled: (ctx) => watermarkOn(ctx.options),
  async run(ctx) {
    // New names each time: the workers remember an open PDF by its path.
    const source = path.join(ctx.workDir, `plain-${randomUUID()}.pdf`);
    const target = path.join(ctx.workDir, `watermarked-${randomUUID()}.pdf`);
    await fs.rename(ctx.document.path, source);
    let doc = await load(source);
    if (doc.isEncrypted) {
      throw userError('This PDF is permission-protected, so the watermark cannot be added to a direct copy of it. Use "Adaptive enhancement", or switch the watermark off to get an exact copy.');
    }
    const total = doc.getPageCount();
    const records = ctx.enhancedPages;
    const already = doc.getPages().map((page, i) => isWatermarked(page) || Boolean(records?.[i].alreadyWatermarked));
    // Reviewed pages were measured when they were processed; the others are read now.
    const spaces = already.map((_, i) => (records ? spaceOf(records[i], ctx.options.pageSize) : undefined));
    const open = spaces.flatMap((s, i) => (s === undefined && !already[i] ? [i] : []));
    if (open.length) for (const [i, space] of await readSpaces(ctx, source, open)) spaces[i] = space;
    const views = doc.getPages().map(visiblePage);
    const places = choosePlaces(views.map(({ width, height }, i) => ({
      width, height, space: spaces[i] ?? null, already: already[i], anyway: Boolean(records?.[i].watermarkAnyway),
    })));

    /** Write the PDF, read it back, and return the pages whose watermark is not where it was planned. */
    const write = async (isolated) => {
      const mark = await prepareWatermark(doc);
      const pages = doc.getPages();
      for (let i = 0; i < total; i += 1) {
        ctx.throwIfCancelled();
        if (isolated.includes(i)) isolateContent(doc, pages[i]);
        if (places[i].box) drawWatermark(pages[i], mark, places[i]);
        if (i % 25 === 24) {
          ctx.reportProgress(total + i, 2 * total, `Adding the watermark to page ${i + 1} of ${total}`);
          await yieldToEventLoop();
        }
      }
      ctx.reportProgress(2 * total - 1, 2 * total, 'Saving and checking the PDF');
      await fs.writeFile(target, await doc.save({ useObjectStreams: true, updateFieldAppearances: false }));
      doc = null;
      const hits = await getEnhancerPool().run({ kind: 'find-watermarks', path: target });
      return places.flatMap(({ box }, i) => {
        if (!box) return [];
        return isRight(hits[i], { x: box.x / views[i].width, y: box.y / views[i].height, width: box.width / views[i].width }) ? [] : [i];
      });
    };
    let wrong = await write([]);
    if (wrong.length) {
      doc = await load(source);
      wrong = await write(wrong);
      if (wrong.length) throw userError(`The watermark could not be placed correctly on page ${wrong[0] + 1}. Switch the watermark off to generate the PDF without it.`);
    }
    await fs.rm(source, { force: true });

    const numbers = (status) => places.flatMap((p, i) => (p.status === status ? [i + 1] : []));
    ctx.document = {
      path: target,
      pages: total,
      watermark: { placed: places.filter((p) => p.box).length, moved: numbers('moved'), missing: numbers('none'), already: numbers('already'), unchecked: numbers('unchecked') },
    };
  },
};
