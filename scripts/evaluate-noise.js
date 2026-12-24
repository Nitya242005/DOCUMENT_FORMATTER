#!/usr/bin/env node
/**
 * Phase 4 evaluation: runs the full page pipeline on synthetic pages with
 * known text and known noise. Reports how many noise marks are left and how
 * many pulli, punctuation marks and strokes were kept, and writes
 * before/after images: the full page and two details at 200%.
 *
 *   node scripts/evaluate-noise.js [outDir]
 *
 * Synthetic pages cannot stand in for real scans: always look at real ones too.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { NOISE_PAGES, buildNoisePage, scoreNoise } from '../tests/helpers/noisePages.js';
import { closeEnhancerPool, enhanceOnWorker, getEnhancerPool } from '../server/services/enhancer.js';

const outDir = path.resolve(process.argv[2] || 'reports/phase4');
const imgDir = path.join(outDir, 'img');
await fs.mkdir(imgDir, { recursive: true });
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-noise-eval-'));
const gray = async (file) => new Uint8Array(await sharp(file).toColourspace('b-w').raw().toBuffer());

/** Original | before noise removal | final page [| detected marks]. */
async function sideBySide(files, crop, zoom, out, overlay) {
  const w = Math.round(crop.width * zoom);
  const h = Math.round(crop.height * zoom);
  const parts = await Promise.all(files.map((f) => sharp(f).extract(crop).resize(w, h, { kernel: zoom >= 1 ? 'nearest' : 'lanczos3' }).toColourspace('srgb').png().toBuffer()));
  const layers = parts.map((input, i) => ({ input, left: i * (w + 12), top: 0 }));
  if (overlay) layers.push({ input: parts[1], left: 3 * (w + 12), top: 0 }, { input: await sharp(overlay).resize(w, h, { fit: 'fill' }).png().toBuffer(), left: 3 * (w + 12), top: 0 });
  const n = overlay ? 4 : 3;
  await sharp({ create: { width: n * w + (n - 1) * 12, height: h, channels: 3, background: '#7a1f2b' } }).composite(layers).png({ compressionLevel: 9, palette: true }).toFile(out);
}

async function run(kind) {
  const page = await buildNoisePage(kind);
  const source = path.join(work, `${kind}.png`);
  await fs.writeFile(source, page.png);
  const r = await enhanceOnWorker({ pageId: kind, source: { type: 'image', path: source, format: 'png' }, outDir: work, strategy: 'auto' });
  const enhanced = r.files.enhanced ?? r.output.path;
  const score = scoreNoise(page, await gray(enhanced), await gray(r.output.path));
  const { width, height } = page;
  const u = page.spec.dpi / 300;
  const crop = (x, y) => {
    const w = Math.round(230 * Math.max(u, 0.6));
    const h = Math.round(170 * Math.max(u, 0.6));
    return { left: Math.max(0, Math.min(width - w, Math.round(x - w / 2))), top: Math.max(0, Math.min(height - h, Math.round(y - h / 2))), width: w, height: h };
  };
  const files = [source, enhanced, r.output.path];
  const mark = page.marks[Math.floor(page.marks.length / 2)] ?? { x: width / 2, y: height / 2 };
  await Promise.all([
    sideBySide(files, { left: 0, top: 0, width, height }, 380 / width, path.join(imgDir, `${kind}-full.png`), r.files.noiseRegions),
    sideBySide(files, crop(330 * u, 250 * u), 2, path.join(imgDir, `${kind}-text-200.png`)),
    sideBySide(files, crop(mark.x, mark.y), 2, path.join(imgDir, `${kind}-noise-200.png`)),
  ]);
  return { kind, method: r.noise.method, summary: r.noise.summary, strategy: r.strategy.label, sizeKept: r.width === width && r.height === height, checks: r.noise.checks, score, ms: r.noise.ms };
}

const kinds = Object.keys(NOISE_PAGES);
const rows = [];
let next = 0;
await Promise.all(Array.from({ length: getEnhancerPool().size }, async () => {
  while (next < kinds.length) {
    const i = next;
    next += 1;
    rows[i] = await run(kinds[i]);
  }
}));
await closeEnhancerPool();
await fs.rm(work, { recursive: true, force: true });

const pct = (v) => `${(v * 100).toFixed(2)}%`;
const noiseText = (s) => Object.entries(s.noise).map(([t, n]) => `${t} ${n.found - n.left}/${n.found}`).join(', ') || '–';
console.table(rows.map((r) => ({
  page: r.kind,
  method: r.method.id,
  'small marks kept': `${r.score.smallKept}/${r.score.smallMarks}`,
  'strokes kept': pct(r.score.strokesKept),
  thickness: pct(r.score.thickness),
  'noise removed': noiseText(r.score),
  grain: `${r.score.grainBefore.toFixed(1)} → ${r.score.grainAfter.toFixed(1)}`,
  ms: r.ms,
})));
await fs.writeFile(path.join(outDir, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`);
await fs.writeFile(path.join(outDir, 'index.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Phase 4: noise removal before and after</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:24px auto;max-width:1640px;padding:0 16px;color:#2b2622}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #ddd6ca;padding:5px 10px;text-align:left}img{max-width:100%;border:1px solid #ddd6ca;margin:4px 0 14px}section{margin-top:36px;border-top:2px solid #7a1f2b}</style></head><body>
<h1>Phase 4: noise removal before and after</h1>
<p>Synthetic pages with known text and known noise. Each image shows the uploaded page, the page before noise removal, and the final page. The full-page image adds the detected marks (green: uncertain, kept). Small marks are the pulli, punctuation marks and diacritics of the true text.</p>
<table><tr><th>Page</th><th>Method</th><th>Small marks kept</th><th>Strokes kept</th><th>Thickness change</th><th>Noise removed</th><th>Background grain</th></tr>
${rows.map((r) => `<tr><td><a href="#${r.kind}">${r.kind}</a></td><td>${r.method.label}</td><td>${r.score.smallKept} of ${r.score.smallMarks}</td><td>${pct(r.score.strokesKept)}</td><td>${pct(r.score.thickness)}</td><td>${noiseText(r.score)}</td><td>${r.score.grainBefore.toFixed(1)} → ${r.score.grainAfter.toFixed(1)}</td></tr>`).join('\n')}
</table>
${rows.map((r) => `<section id="${r.kind}"><h2>${r.kind}</h2><p>${r.method.label}. ${r.method.reason} ${r.summary}</p>
<img loading="lazy" src="img/${r.kind}-full.png" alt="${r.kind}, full page"><h3>Text at 200%</h3><img loading="lazy" src="img/${r.kind}-text-200.png" alt="${r.kind}, text at 200%">
<h3>Noise at 200%</h3><img loading="lazy" src="img/${r.kind}-noise-200.png" alt="${r.kind}, noise at 200%"></section>`).join('\n')}
</body></html>
`);
console.log(`Report: ${path.join(outDir, 'index.html')}`);
