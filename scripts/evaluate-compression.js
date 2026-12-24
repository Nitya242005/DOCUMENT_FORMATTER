/**
 * Phase 7 evaluation: run the real compression stage on PDFs of many kinds, below and above
 * 50 MB, read the results back, compare every page with the PDF before compression, and write
 * before/after pictures (full page, 100% and 200% at the place that changed most).
 *
 *   node scripts/evaluate-compression.js [output folder] [own.pdf ...]
 *
 * With PDFs of your own, those are used in place of the built-in documents. The PDFs themselves
 * are large and are deleted afterwards; add --keep to keep them.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { compressStage } from '../server/pipeline/stages/compress.js';
import { compareImages } from '../server/compression/quality.js';
import { closeEnhancerPool } from '../server/services/enhancer.js';
import { closeCachedDocument, renderPdfPage } from '../server/imaging/pdfRenderer.js';
import { A4, imagePdf, pixels } from '../tests/helpers/compressionPdfs.js';
import { makePdf } from '../tests/helpers/watermarkPages.js';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const [outArg = 'reports/phase7', ...own] = args.filter((a) => a !== '--keep');
const out = path.resolve(outArg);
const img = path.join(out, 'img');
await fs.mkdir(img, { recursive: true });

const PICTURES = 3; // pages of each document shown in the report
const mb = (bytes) => (bytes < 1e5 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

/** The same page many times over, each copy different in one pixel so that it cannot be shared. */
const copies = (page, count) => Array.from({ length: count }, (_, i) => {
  const data = Buffer.from(page.data);
  data[i * page.channels] ^= 1;
  return { ...page, data };
});
const at300 = { width: 2480, height: 3508 };

const documents = {
  'Small PDF: one black-and-white page': async () => imagePdf([await pixels({ kind: 'bw' })]),
  'Fax-coded (CCITT) scan, 2 pages': async () => imagePdf([{ ...(await pixels({ kind: 'bw', ...at300 })), store: 'g4' }, { ...(await pixels({ kind: 'bw' })), store: 'g4' }]),
  'Text as text, no images, turned page': async () => makePdf([{ size: A4, text: 'Vector text stays vector text' }, { size: [842, 595], text: 'Landscape', rotate: 90 }]),
  'Mixed: 150, 300 and 600 dpi; grey, picture, colour': async () => imagePdf([
    await pixels({ kind: 'grey' }), await pixels({ kind: 'photo', ...at300 }), await pixels({ kind: 'colour' }), { ...(await pixels({ kind: 'grey', width: 4960, height: 7016 })), size: A4 },
  ]),
  'Over 50 MB: 600 dpi black-and-white, saved in colour': async () => {
    const page = await pixels({ kind: 'bw', width: 4960, height: 7016 });
    return imagePdf([{ ...page, as: 'rgb', store: 'none' }]);
  },
  'Over 50 MB: grey 300 dpi scans on grainy paper, 13 pages': async () => imagePdf(copies(await pixels({ kind: 'grain', ...at300, grain: 24 }), 13)),
  'Over 50 MB: pages with pictures, 20 pages': async () => {
    const page = await pixels({ kind: 'colour', ...at300 });
    return imagePdf([...copies(page, 6), ...copies(await pixels({ kind: 'photo', ...at300 }), 4), ...copies(await pixels({ kind: 'grain', ...at300, grain: 30 }), 10)]);
  },
  'Over 50 MB: high-quality JPEG scans, 14 pages': async () => imagePdf(copies(await pixels({ kind: 'grain', ...at300, grain: 60 }), 14).map((p) => ({ ...p, store: 'jpeg', quality: 99 }))),
  'Over 50 MB, cannot be saved: random colour pixels, 6 pages': async () => imagePdf(copies(await pixels({ kind: 'static', width: 1700, height: 2000 }), 6).map((p) => ({ ...p, size: A4 }))),
};
const sources = own.length ? own.map((file) => [path.basename(file), () => fs.readFile(file)]) : Object.entries(documents);

const picture = (r) => sharp(Buffer.from(r.rgb.buffer, r.rgb.byteOffset, r.rgb.byteLength), { raw: { width: r.width, height: r.height, channels: 3 } });

/** The 760 × 300 window in which the two pages differ most; the middle of the page if nowhere. */
function changedMost(a, b, width, height) {
  const cell = 40;
  let best = { sum: 0, x: width / 2, y: height / 2 };
  for (let y = 0; y + cell <= height; y += cell) {
    for (let x = 0; x + cell <= width; x += cell) {
      let sum = 0;
      for (let j = y; j < y + cell; j += 1) for (let i = (j * width + x) * 3, end = i + cell * 3; i < end; i += 1) sum += (a[i] - b[i]) ** 2;
      if (sum > best.sum) best = { sum, x: x + cell / 2, y: y + cell / 2 };
    }
  }
  const w = Math.min(width, 760);
  const h = Math.min(height, 300);
  return { left: Math.round(Math.max(0, Math.min(width - w, best.x - w / 2))), top: Math.round(Math.max(0, Math.min(height - h, best.y - h / 2))), width: w, height: h };
}

/** Up to six pages of A and B, displayed at 200%: the largest change of any pixel. */
async function comparePixels(a, b, count) {
  let peak = 0;
  for (let k = 0; k < Math.min(6, count); k += 1) {
    const page = Math.floor((k * count) / Math.min(6, count));
    const views = [await renderPdfPage(a, page, 192), await renderPdfPage(b, page, 192)];
    if (views[0].rgb.length !== views[1].rgb.length) return 255;
    for (let i = 0; i < views[0].rgb.length; i += 1) peak = Math.max(peak, Math.abs(views[0].rgb[i] - views[1].rgb[i]));
  }
  await closeCachedDocument();
  return peak;
}

const rows = [];
const pictures = [];
for (const [s, [label, make]] of sources.entries()) {
  const before = path.join(out, `before-${s + 1}.pdf`);
  const after = path.join(out, `after-${s + 1}.pdf`);
  const work = path.join(out, `work-${s + 1}.pdf`);
  await fs.writeFile(before, await make());
  await fs.copyFile(before, work);
  const input = (await fs.stat(before)).size;
  // As in the review: every document goes through the compression, also the small ones.
  const ctx = { workDir: out, inputs: [{ size: input }], enhancedPages: [], document: { path: work, pages: 0 }, throwIfCancelled() {}, reportProgress() {} };
  const started = Date.now();
  await compressStage.run(ctx);
  const seconds = (Date.now() - started) / 1000;
  await fs.rename(ctx.document.path, after);
  const c = ctx.document.compression;
  // A: the PDF as it was (`before`), B: lossless, C: checked. One of them is the file above.
  const versions = ctx.document.versions ?? [];
  const lossless = versions.find((v) => v.id === 'lossless');
  const exact = lossless ? await comparePixels(before, lossless.path === ctx.document.path ? after : lossless.path, c.pages.length) : null;
  for (const v of versions) if (v.path !== ctx.document.path) await fs.rm(v.path, { force: true });
  const size = (await fs.stat(after)).size;

  const worst = { dot: 0, tone: 0, detail: 1, psnr: 99 };
  let sameSize = true;
  const count = c.pages.length;
  const step = Math.max(1, Math.floor(count / PICTURES));
  for (let i = 0, shown = 0; i < count && shown < PICTURES; i += step, shown += 1) {
    const views = [];
    for (const zoom of [192, 96]) for (const file of [before, after]) views.push(await renderPdfPage(file, i, zoom)); // 200% and 100% of a 96 dpi screen
    await closeCachedDocument();
    const [a, b, a100, b100] = views;
    sameSize &&= a.width === b.width && a.height === b.height;
    const q = compareImages(a.rgb, b.rgb, { width: a.width, height: a.height, channels: 3 });
    for (const key of ['dot', 'tone']) worst[key] = Math.max(worst[key], q[key]);
    for (const key of ['detail', 'psnr']) worst[key] = Math.min(worst[key], q[key]);
    const cut = changedMost(a.rgb, b.rgb, a.width, a.height);
    const half = { left: Math.floor(cut.left / 2), top: Math.floor(cut.top / 2), width: Math.min(a100.width - Math.floor(cut.left / 2), 380), height: Math.min(a100.height - Math.floor(cut.top / 2), 150) };
    const name = `${s + 1}-${i + 1}`;
    await Promise.all([[a, a100, 'before'], [b, b100, 'after']].flatMap(([big, normal, side]) => [
      picture(big).resize(420, 420, { fit: 'inside' }).png().toFile(path.join(img, `${name}-${side}.png`)),
      picture(normal).extract(half).png().toFile(path.join(img, `${name}-${side}-100.png`)),
      picture(big).extract(cut).png().toFile(path.join(img, `${name}-${side}-200.png`)),
    ]));
    pictures.push({ name, title: `${label}, page ${i + 1}`, page: c.pages[i], figures: q });
  }
  if (!keep) await Promise.all([before, after].map((file) => fs.rm(file, { force: true })));
  rows.push({ label, count, size, sameSize, worst, exact, versions: versions.map((v) => ({ letter: v.letter, label: v.label, size: v.size })), ...c, seconds });
}
await closeEnhancerPool();

const status = { lossless: 'no loss', checked: 'small, checked changes', over: 'not reached: full quality kept', 'not-needed': 'not needed' };
const methods = (r) => [...new Set(r.pages.map((p) => p.method))].join('; ');
// JPEG pages kept as pixels: this reader decodes a JPEG by its own rounding, up to one level away.
const fromJpeg = (r) => r.pages.some((p) => /JPEG/.test(p.stored ?? '') && !/JPEG/.test(p.method));
const versionSize = (r, letter) => { const v = r.versions.find((x) => x.letter === letter); return v ? mb(v.size) : '–'; };
const percent = (x) => `${(100 * x).toFixed(1)}%`;
const good = (r) => r.sameSize && r.size === r.final && r.met === (r.size < r.target) && r.worst.dot <= 14 && (r.status !== 'lossless' || r.worst.dot <= (r.exact ? 1 : 0)) && (r.exact ?? 0) <= (fromJpeg(r) ? 1 : 0);
const lines = [
  '# Phase 7: compression before and after',
  '',
  'The limit is 50 MB = 50,000,000 bytes. Every result was read back with a PDF reader. *Largest change of a dot* is the largest change of the mean of any 3 × 3 pixels at 200% zoom (0 to 255; 0 = identical); *detail* is the structural similarity of the worst region (1 = identical).',
  '',
  '| Document | Pages | Before | Lossless | Final | Below 50 MB | Result | Method | Dot | Detail | Seconds | |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.label} | ${r.count} | ${mb(r.before)} | ${mb(r.lossless)} | ${mb(r.final)} | ${r.met ? 'yes' : '**no**'} | ${status[r.status]} | ${methods(r)} | ${r.worst.dot} | ${r.worst.detail} | ${r.seconds.toFixed(0)} | ${good(r) ? 'ok' : 'CHECK'} |`),
  '',
  '## The three versions',
  '',
  'A is the PDF as it was. B has the same pixels in less space; *largest pixel change* is measured between A and B at 200%. C has small changes that passed the quality check and is not lossless.',
  '',
  '| Document | A. Original quality | B. Lossless optimized | Largest pixel change in B | C. Quality-controlled compressed | Still above the limit in B | Came as JPEG | More without loss? | Memory |',
  '|---|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.label} | ${mb(r.before)} | ${versionSize(r, 'B')} | ${r.exact ?? '–'} | ${versionSize(r, 'C')} | ${r.analysis?.gap ? `${mb(r.analysis.gap)} (${percent(r.analysis.needed)})` : 'no'} | ${r.analysis ? percent(r.analysis.lossyShare) : '–'} | ${r.analysis?.gap ? (r.analysis.realistic ? 'a little' : 'not realistic') : '–'} | ${r.peakMemory ? mb(r.peakMemory) : '–'} |`),
  '',
  '## Every page of version B or C',
  '',
  ...rows.flatMap((r) => [`<details><summary>${r.label}</summary>`, '', '| Page | Pixels | dpi | Colours used | Bits per pixel stored | Before | After | Share | Method | |', '|---|---|---|---|---|---|---|---|---|---|',
    ...r.pages.map((p) => `| ${p.page} | ${p.width ? `${p.width} × ${p.height}` : '–'} | ${p.dpi ?? '–'} | ${p.used ? `${p.used.colour}${p.used.tones > 2 ? `, ${p.used.tones} tones` : ''}` : p.colour} | ${p.bitsPerPixel ?? '–'} | ${mb(p.before)} | ${mb(p.after)} | ${percent(p.share)} | ${p.stored ?? 'No image'} → ${p.method} | ${p.lossless ? 'no loss' : 'checked'} |`), '', '</details>', '']),
  '## Versions tried for the large documents',
  '',
  '| Document | Compression | Size | Images made smaller | Refused by the quality check |',
  '|---|---|---|---|---|',
  ...rows.filter((r) => r.attempts.length > 1).flatMap((r) => r.attempts.map((a) => `| ${r.label} | ${a.label} | ${a.estimated ? 'about ' : ''}${mb(a.size)} | ${a.estimated ? 'estimated only' : a.changed} | ${a.refused} |`)),
  '',
  ...pictures.flatMap(({ name, title, page, figures }) => [
    `## ${title}`, '',
    `${page.width ? `${page.width} × ${page.height} pixels, ${page.dpi} dpi, ${page.colour.toLowerCase()}. ` : ''}${page.stored ?? 'No image'} → ${page.method}, ${mb(page.before)} → ${mb(page.after)}. Displayed at 200%: ${figures.peak === 0 ? 'identical' : `largest pixel change ${figures.peak}, ${figures.psnr} dB`}.${page.refused ? ` Refused: ${page.refused}.` : ''}`, '',
    '| | Before compression | After |', '|---|---|---|',
    `| Full page | ![](img/${name}-before.png) | ![](img/${name}-after.png) |`,
    `| 100% | ![](img/${name}-before-100.png) | ![](img/${name}-after-100.png) |`,
    `| 200% | ![](img/${name}-before-200.png) | ![](img/${name}-after-200.png) |`, '',
  ]),
];
await fs.writeFile(path.join(out, 'report.md'), lines.join('\n'));
await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(rows, null, 2));
console.log(lines.slice(4, 6 + rows.length).join('\n'));
console.log(`\nReport: ${path.join(out, 'report.md')}`);
if (!rows.every(good)) process.exitCode = 1;
