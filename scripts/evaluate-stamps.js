#!/usr/bin/env node
/**
 * Phase 5 evaluation: runs the full page pipeline on synthetic pages with known
 * text and known stamps. Reports what was detected, how much stamp ink is left
 * and how many letters, pulli and punctuation marks were kept, and writes
 * before/after images: the full page and one stamp at 100%.
 *
 *   node scripts/evaluate-stamps.js [outDir]
 *
 * Synthetic pages cannot stand in for real scans: always look at real ones too.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { STAMP_PAGES, buildStampPage, scoreStamp } from '../tests/helpers/stampPages.js';
import { closeEnhancerPool, enhanceOnWorker, getEnhancerPool } from '../server/services/enhancer.js';

const outDir = path.resolve(process.argv[2] || 'reports/phase5');
const imgDir = path.join(outDir, 'img');
await fs.mkdir(imgDir, { recursive: true });
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-stamp-eval-'));
const gray = async (file) => new Uint8Array(await sharp(file).toColourspace('b-w').raw().toBuffer());

/** Original | before stamp removal | final page [| detected stamps]. */
async function sideBySide(files, crop, scale, out, overlay) {
  const w = Math.round(crop.width * scale);
  const h = Math.round(crop.height * scale);
  const parts = await Promise.all(files.map((f) => sharp(f).extract(crop).resize(w, h, { kernel: 'lanczos3' }).toColourspace('srgb').png().toBuffer()));
  const layers = parts.map((input, i) => ({ input, left: i * (w + 12), top: 0 }));
  if (overlay) layers.push({ input: parts[1], left: 3 * (w + 12), top: 0 }, { input: await sharp(overlay).resize(w, h, { fit: 'fill' }).png().toBuffer(), left: 3 * (w + 12), top: 0 });
  const n = overlay ? 4 : 3;
  await sharp({ create: { width: n * w + (n - 1) * 12, height: h, channels: 3, background: '#7a1f2b' } }).composite(layers).png({ compressionLevel: 9, palette: true }).toFile(out);
}

async function run(kind) {
  const page = await buildStampPage(kind);
  const { width, height } = page;
  const source = path.join(work, `${kind}.png`);
  await fs.writeFile(source, page.png);
  const base = { source: { type: 'image', path: source, format: 'png' }, outDir: work, strategy: 'auto' };
  const r = await enhanceOnWorker({ ...base, pageId: kind });
  const before = r.files.stamped ?? r.output.path;
  const score = scoreStamp(page, await gray(before), await gray(r.output.path));
  const files = [source, before, r.output.path];
  await sideBySide(files, { left: 0, top: 0, width, height }, 380 / width, path.join(imgDir, `${kind}-full.png`), r.files.stampRegions);
  const s = page.stamps[0] ?? { x: 0.5, y: 0.75 };
  const crop = { width: 560, height: 520 };
  crop.left = Math.max(0, Math.min(width - crop.width, Math.round(s.x * width - crop.width / 2)));
  crop.top = Math.max(0, Math.min(height - crop.height, Math.round(s.y * height - crop.height / 2)));
  await sideBySide(files, crop, 1, path.join(imgDir, `${kind}-stamp-100.png`));
  return { kind, expected: page.spec.expect, stamps: r.stamps, score, sizeKept: r.width === width && r.height === height };
}

const kinds = Object.keys(STAMP_PAGES);
const results = new Array(kinds.length);
let next = 0;
await Promise.all(Array.from({ length: getEnhancerPool().size }, async () => {
  while (next < kinds.length) {
    const i = next;
    next += 1;
    results[i] = await run(kinds[i]);
  }
}));
await closeEnhancerPool();
await fs.rm(work, { recursive: true, force: true });

const pct = (v) => `${(v * 100).toFixed(1)}%`;
const lines = [
  '# Phase 5: stamp detection and removal on synthetic pages',
  '',
  'Known text and known stamps, so every figure is counted. These pages do not prove that real scans are handled; see the README for the results on real pages.',
  '',
  '| Page | Expected | Found | Stamp ink left | Marks kept | Pulli and punctuation kept | Text ink kept |',
  '|---|---|---|---|---|---|---|',
  ...results.map(({ kind, expected, stamps, score: s }) => `| ${kind} | ${expected} | ${stamps.detections.map((d) => `${d.status} (${d.confidence})`).join(', ') || 'nothing'} | ${stamps.removedCount ? pct(s.stampLeft) : '–'} | ${s.marksKept}/${s.marks} | ${s.smallKept}/${s.small} | ${pct(s.textKept)} |`),
  '',
  ...results.flatMap(({ kind }) => [`## ${kind}`, '', 'Original, before stamp removal, final page, detected stamps:', '', `![${kind}](img/${kind}-full.png)`, '', `![${kind} at 100%](img/${kind}-stamp-100.png)`, '']),
];
await fs.writeFile(path.join(outDir, 'report.md'), lines.join('\n'));
await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(results, null, 2));
console.log(lines.slice(4, 6 + results.length + 1).join('\n'));
console.log(`\nReport: ${path.join(outDir, 'report.md')}`);
