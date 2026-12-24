/**
 * Phase 6 evaluation: add the watermark to PDFs of many kinds with the real pipeline stage, read
 * the result back, and write before/after pictures (full page and 200%) with a report.
 *
 *   node scripts/evaluate-watermark.js [output folder] [own.pdf ...]
 *
 * With PDFs of your own, those are used in place of the built-in test pages.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { watermarkStage } from '../server/pipeline/stages/watermark.js';
import { closeEnhancerPool } from '../server/services/enhancer.js';
import { closeCachedDocument, renderPdfPage } from '../server/imaging/pdfRenderer.js';
import { SIZES, comparePages, makePdf, pageImage } from '../tests/helpers/watermarkPages.js';

const [, , outArg = 'reports/phase6', ...own] = process.argv;
const out = path.resolve(outArg);
const img = path.join(out, 'img');
await fs.mkdir(img, { recursive: true });

async function builtIn() {
  const scan = async (label, size, options) => ({ label, pdf: await makePdf([{ size, image: await pageImage(options) }]) });
  return Promise.all([
    scan('A4 portrait, free bottom', SIZES.a4, {}),
    scan('A4, page number at the bottom', SIZES.a4, { bottom: 'pageNumber' }),
    scan('A4, footnotes to the bottom', SIZES.a4, { bottom: 'footnotes' }),
    scan('A4, text close to the edge', SIZES.a4, { bottom: 'closeToEdge' }),
    scan('A4, very faint note at the bottom', SIZES.a4, { bottom: 'faintNote' }),
    scan('A4, picture over the whole page', SIZES.a4, { bottom: 'picture' }),
    scan('A5 portrait, 150 dpi', SIZES.a5, { width: 874, height: 1240, bottom: 'pageNumber' }),
    scan('A4 landscape', SIZES.landscape, { width: 1754, height: 1240, bottom: 'pageNumber' }),
    scan('Palm leaf, 42 × 6 cm', SIZES.palmLeaf, { width: 2480, height: 354 }),
    scan('A4, 600 dpi', SIZES.a4, { width: 4960, height: 7016, bottom: 'pageNumber' }),
    scan('A4, brown paper', SIZES.a4, { paper: 150 }),
    { label: 'Born-digital text, turned by 90°', pdf: await makePdf([{ size: SIZES.a4, text: 'Vector text stays vector text', rotate: 90 }]) },
  ]);
}
const sources = own.length ? await Promise.all(own.map(async (file) => ({ label: path.basename(file), pdf: await fs.readFile(file) }))) : await builtIn();

const rows = [];
for (const [s, { label, pdf }] of sources.entries()) {
  const before = path.join(out, `before-${s + 1}.pdf`);
  const after = path.join(out, `after-${s + 1}.pdf`);
  await fs.writeFile(before, pdf);
  await fs.writeFile(path.join(out, 'work.pdf'), pdf);
  const ctx = { workDir: out, options: { watermark: true }, enhancedPages: null, document: { path: path.join(out, 'work.pdf') }, throwIfCancelled() {}, reportProgress() {} };
  await watermarkStage.run(ctx);
  await fs.rename(ctx.document.path, after);
  const pages = await comparePages(before, after, { dpi: 150 });
  const w = ctx.document.watermark;
  for (const [i, p] of pages.entries()) {
    const name = `${s + 1}-${i + 1}`;
    if (i < 12) { // pictures of the first pages only
      const views = [];
      for (const file of [before, after]) views.push(await renderPdfPage(file, i, 192)); // 200% of a 96 dpi screen
      await closeCachedDocument();
      const [a, b] = views.map((r) => sharp(r.rgb, { raw: { width: r.width, height: r.height, channels: 3 } }));
      const { width, height } = views[1];
      const cy = p.mark ? (1 - p.mark.y) * height : height;
      const cx = p.mark ? (p.mark.x + p.mark.width / 2) * width : width / 2;
      const cut = { width: Math.min(width, 760), height: Math.min(height, 260) };
      cut.left = Math.round(Math.max(0, Math.min(width - cut.width, cx - cut.width / 2)));
      cut.top = Math.round(Math.max(0, Math.min(height - cut.height, cy - cut.height / 2)));
      await Promise.all([[a, 'before'], [b, 'after']].flatMap(([image, side]) => [
        image.clone().resize(420, 420, { fit: 'inside' }).png().toFile(path.join(img, `${name}-${side}.png`)),
        image.clone().extract(cut).png().toFile(path.join(img, `${name}-${side}-200.png`)),
      ]));
    }
    rows.push({ name, label: pages.length > 1 ? `${label}, page ${i + 1}` : label, status: w.missing.includes(i + 1) ? 'not added: no free space' : w.unchecked.includes(i + 1) ? 'usual place, not checked' : w.moved.includes(i + 1) ? 'moved' : 'usual or common place', pictures: i < 12, ...p, fromBottom: p.mark ? p.mark.y : null });
  }
}
await closeEnhancerPool();

const good = (r) => r.sameSize && r.outside === 0 && (r.found === 1 ? r.contentUnder < 40 : r.found === 0 && r.status.startsWith('not added'));
const lines = [
  '# Phase 6: watermark before and after',
  '',
  'The PDFs were read back after the watermark was added. *Outside* is the largest change of any pixel outside the watermark (0 to 255); *under it* is how much darker than the paper the page was where the watermark stands (paper grain gives small values).',
  '',
  '| Page | Watermarks | Place | Same page size | Outside | Under it | |',
  '|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.label} | ${r.found} | ${r.status}${r.mark ? `, ${(r.mark.y * 100).toFixed(1)}% above the bottom` : ''} | ${r.sameSize ? 'yes' : 'NO'} | ${r.outside} | ${r.found ? r.contentUnder : '–'} | ${good(r) ? 'ok' : 'CHECK'} |`),
  '',
  ...rows.filter((r) => r.pictures).flatMap((r) => [
    `## ${r.label}`, '', '| Before | After |', '|---|---|', `| ![](img/${r.name}-before.png) | ![](img/${r.name}-after.png) |`, `| ![](img/${r.name}-before-200.png) | ![](img/${r.name}-after-200.png) |`, '',
  ]),
];
await fs.writeFile(path.join(out, 'report.md'), lines.join('\n'));
await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(rows, null, 2));
console.log(lines.slice(4, 6 + rows.length).join('\n'));
console.log(`\nReport: ${path.join(out, 'report.md')}`);
if (!rows.every(good)) process.exitCode = 1;
