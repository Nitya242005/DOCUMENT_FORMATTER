#!/usr/bin/env node
/**
 * Phase 3 evaluation: runs the full page pipeline (edge cleaning + adaptive
 * enhancement) on synthetic pages with edge artefacts and exact ground truth.
 * Reports what was detected, how much of the artefacts is left and how much
 * text was kept, and writes before/after images: the full page, every edge
 * and corner at 100%, and one detail at 200%.
 *
 *   node scripts/evaluate-edges.js [outDir]
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildEdgePage, EDGE_CASES, scoreCleaning } from '../tests/helpers/edgePages.js';
import { luma } from '../server/imaging/ops.js';
import { enhanceOnWorker, closeEnhancerPool, getEnhancerPool } from '../server/services/enhancer.js';

const outDir = path.resolve(process.argv[2] || 'reports/phase3');
const imgDir = path.join(outDir, 'img');
await fs.mkdir(imgDir, { recursive: true });
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-edges-'));

const lumaOf = async (file) => {
  const { data, info } = await sharp(file).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return luma(data, info.width, info.height);
};

/** Images next to each other: original | edge cleaning only | final page [| detected regions]. */
async function sideBySide(files, crop, zoom, out, overlay) {
  const w = Math.round(crop.width * zoom);
  const h = Math.round(crop.height * zoom);
  const piece = (f) => sharp(f).extract(crop).resize(w, h, { kernel: zoom >= 1 ? 'nearest' : 'lanczos3' }).png().toBuffer();
  const parts = await Promise.all(files.map(piece));
  const layers = parts.map((input, i) => ({ input, left: i * (w + 12), top: 0 }));
  if (overlay) {
    const left = parts.length * (w + 12);
    layers.push({ input: parts[0], left, top: 0 }, { input: await sharp(overlay).resize(w, h, { fit: 'fill' }).png().toBuffer(), left, top: 0 });
  }
  const n = parts.length + (overlay ? 1 : 0);
  await sharp({ create: { width: n * w + (n - 1) * 12, height: h, channels: 3, background: '#7a1f2b' } }).composite(layers).png({ compressionLevel: 9 }).toFile(out);
}

async function run(kind) {
  const page = await buildEdgePage(kind);
  const source = path.join(work, `${kind}.png`);
  await fs.writeFile(source, page.png);
  const r = await enhanceOnWorker({ pageId: kind, source: { type: 'image', path: source, format: 'png' }, outDir: work, strategy: 'auto' });
  const cleaned = r.files.cleaned ?? source;
  const files = [source, cleaned, r.output.path];
  const [before, afterClean, afterFinal] = (await Promise.all(files.map(lumaOf))).map((l) => scoreCleaning(page, l));
  const { width: w, height: h } = page;
  const cw = 420;
  const ch = 260;
  const spots = {
    top: [(w - cw) / 2, 0], bottom: [(w - cw) / 2, h - ch], left: [0, 0.6 * h], right: [w - cw, 0.68 * h],
    'top-left': [0, 0], 'top-right': [w - cw, 0], 'bottom-left': [0, h - ch], 'bottom-right': [w - cw, h - ch],
  };
  const at = ([x, y], width = cw, height = ch) => ({ left: Math.round(x), top: Math.round(y), width, height });
  await Promise.all([
    sideBySide(files, at([0, 0], w, h), 380 / w, path.join(imgDir, `${kind}-full.png`), r.files.regions),
    ...Object.entries(spots).map(([name, p]) => sideBySide(files, at(p), 1, path.join(imgDir, `${kind}-${name}.png`))),
    sideBySide(files, at([w - 210, h - 200], 210, 130), 2, path.join(imgDir, `${kind}-200.png`)),
  ]);
  return {
    kind,
    summary: r.edges.summary,
    operations: r.edges.operations.map((o) => ({ label: o.label, place: o.place, action: o.action })),
    strategy: r.strategy.label,
    size: [r.width, r.height],
    dimensionsKept: r.width === w && r.height === h,
    before, afterClean, afterFinal,
    ms: r.edges.ms,
    spots: Object.keys(spots),
  };
}

const kinds = Object.keys(EDGE_CASES);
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

const pct = (v) => `${(v * 100).toFixed(1)}%`;
console.table(rows.map((r) => ({
  page: r.kind,
  'artefacts left': pct(r.afterFinal.artefactLeft),
  'shade before': r.before.shadeLeft.toFixed(1),
  'shade after': r.afterClean.shadeLeft.toFixed(1),
  'text before': pct(r.before.textKept),
  'text after cleaning': pct(r.afterClean.textKept),
  'text final': pct(r.afterFinal.textKept),
  ms: r.ms,
})));
await fs.writeFile(path.join(outDir, 'results.json'), `${JSON.stringify(rows, null, 2)}\n`);
await fs.writeFile(path.join(outDir, 'index.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Phase 3: edge cleaning before and after</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:24px auto;max-width:1640px;padding:0 16px;color:#2b2622}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #ddd6ca;padding:5px 10px;text-align:left}img{max-width:100%;border:1px solid #ddd6ca;margin:4px 0 14px}section{margin-top:36px;border-top:2px solid #7a1f2b}</style></head><body>
<h1>Phase 3: edge cleaning before and after</h1>
<p>Synthetic pages with known ground truth. Each image shows the original page, the page after edge cleaning only, and the final page after enhancement. The full-page image adds the detected regions.</p>
<table><tr><th>Page</th><th>What was done</th><th>Artefacts left</th><th>Shade (grey levels)</th><th>Text pixels dark: before / cleaned / final</th></tr>
${rows.map((r) => `<tr><td><a href="#${r.kind}">${r.kind}</a></td><td>${r.summary}</td><td>${pct(r.afterFinal.artefactLeft)}</td><td>${r.before.shadeLeft.toFixed(1)} → ${r.afterClean.shadeLeft.toFixed(1)}</td><td>${pct(r.before.textKept)} / ${pct(r.afterClean.textKept)} / ${pct(r.afterFinal.textKept)}</td></tr>`).join('\n')}
</table>
${rows.map((r) => `<section id="${r.kind}"><h2>${r.kind}</h2><p>${r.summary} Then: ${r.strategy}. ${r.size.join(' × ')} px${r.dimensionsKept ? ', unchanged' : ' (CHANGED)'}.</p>
<img loading="lazy" src="img/${r.kind}-full.png" alt="${r.kind}, full page"><h3>200%, bottom-right corner</h3><img loading="lazy" src="img/${r.kind}-200.png" alt="${r.kind}, 200%">
<details><summary>Every edge and corner at 100%</summary>${r.spots.map((n) => `<h4>${n}</h4><img loading="lazy" src="img/${r.kind}-${n}.png" alt="${r.kind}, ${n}">`).join('')}</details></section>`).join('\n')}
</body></html>
`);
console.log(`Report: ${path.join(outDir, 'index.html')}`);
