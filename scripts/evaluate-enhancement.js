#!/usr/bin/env node
/**
 * Phase 2 evaluation: runs the adaptive engine on synthetic Tamil manuscript
 * pages with known ground truth and reports, per page type:
 *   - the detected condition and chosen processing,
 *   - F-measure of the text against ground truth BEFORE (original page,
 *     Otsu) and AFTER (processed page, Otsu),
 *   - F-measure of a naive one-size-fits-all global threshold, for contrast,
 *   - stroke weight relative to the true text (1.00 = exact),
 * and writes before/after comparison images + an HTML report.
 *
 *   node scripts/evaluate-enhancement.js [outDir] [--quick]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { buildPage, PAGE_TYPES, fMeasure } from '../tests/helpers/manuscripts.js';
import { enhancePage } from '../server/imaging/enhance/enhancePage.js';
import { histogram, otsu, luma } from '../server/imaging/ops.js';

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const outDir = path.resolve(args.find((a) => !a.startsWith('--')) || 'reports/phase2');
await fs.mkdir(path.join(outDir, 'img'), { recursive: true });

const otsuBinary = (gray) => {
  const t = otsu(histogram(gray));
  return gray.map((v) => (v <= t ? 1 : 0));
};
const grayOf = async (file) => {
  const { data } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
};

/** Side-by-side image: original | processed, from a crop at a given zoom. */
async function comparison(beforeFile, afterFile, crop, zoom, outFile) {
  const piece = (f) => sharp(f).extract(crop).resize(Math.round(crop.width * zoom), Math.round(crop.height * zoom), { kernel: 'nearest' }).png().toBuffer();
  const [a, b] = await Promise.all([piece(beforeFile), piece(afterFile)]);
  const w = Math.round(crop.width * zoom);
  const h = Math.round(crop.height * zoom);
  await sharp({ create: { width: w * 2 + 12, height: h, channels: 3, background: '#7a1f2b' } })
    .composite([{ input: a, left: 0, top: 0 }, { input: b, left: w + 12, top: 0 }])
    .png().toFile(outFile);
}

const rows = [];
const types = quick ? ['clean-bw', 'pale', 'yellow-aged'] : Object.keys(PAGE_TYPES);
for (const type of types) {
  const page = await buildPage(type);
  const srcFile = path.join(outDir, 'img', `${type}-source.png`);
  await fs.writeFile(srcFile, page.png);
  const result = await enhancePage({
    pageId: type,
    source: { type: 'image', path: srcFile, format: 'png' },
    outDir: path.join(outDir, 'img'),
    strategy: 'auto',
  });
  const outFile = result.output.path;
  const before = fMeasure(otsuBinary(await grayOf(srcFile)), page.truth);
  const afterGray = await grayOf(outFile);
  const after = fMeasure(otsuBinary(afterGray), page.truth);
  const inkArea = otsuBinary(afterGray).reduce((s, v) => s + v, 0);
  const trueArea = page.truth.reduce((s, v) => s + v, 0);
  // Unchanged-ness for clean pages: mean absolute difference vs original luma.
  const { data: srcRgb } = await sharp(srcFile).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const srcLuma = luma(srcRgb, page.width, page.height);
  let diff = 0;
  for (let i = 0; i < srcLuma.length; i += 1) diff += Math.abs(srcLuma[i] - afterGray[i]);

  // Crops: full page, normal reading (50%), 100% and 200% around the first lines.
  const dpiScale = page.width / 1749;
  const crop100 = { left: Math.round(130 * dpiScale), top: Math.round(130 * dpiScale), width: Math.round(700 * dpiScale), height: Math.round(260 * dpiScale) };
  const crop200 = { left: crop100.left, top: crop100.top, width: Math.round(crop100.width / 2), height: Math.round(crop100.height / 2) };
  await comparison(srcFile, outFile, { left: 0, top: 0, width: page.width, height: page.height }, 400 / page.width, path.join(outDir, 'img', `${type}-full.png`));
  await comparison(srcFile, outFile, { left: 0, top: 0, width: page.width, height: Math.round(page.height * 0.4) }, 0.5, path.join(outDir, 'img', `${type}-reading.png`));
  await comparison(srcFile, outFile, crop100, 1, path.join(outDir, 'img', `${type}-100.png`));
  await comparison(srcFile, outFile, crop200, 2, path.join(outDir, 'img', `${type}-200.png`));

  rows.push({
    type,
    expected: page.expect,
    category: result.classification.category,
    label: result.strategy.label,
    candidate: result.strategy.candidateLabel,
    fallback: result.strategy.fallback,
    fBefore: before.f,
    fAfter: after.f,
    weight: inkArea / trueArea,
    meanChange: diff / srcLuma.length,
    reasons: result.classification.reasons,
    quality: result.quality,
    attempts: result.attempts,
    ms: result.timings.totalMs,
    size: `${page.width}×${page.height}`,
  });
  const r = rows.at(-1);
  console.log(`${type.padEnd(14)} ${String(r.category).padEnd(13)} ${(r.expected ? (r.expected === r.category ? 'ok  ' : 'MISS') : '    ')} F ${r.fBefore.toFixed(3)} → ${r.fAfter.toFixed(3)}  weight ${r.weight.toFixed(2)}  Δ${r.meanChange.toFixed(1)}  ${r.ms}ms  ${r.candidate}${r.fallback ? ' [fallback]' : ''}`);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Phase 2 enhancement report</title>
<style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:1200px;margin:24px auto;padding:0 16px;color:#1f1d1a}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}th{background:#f6e9ea}
.ok{color:#1e7b4c;font-weight:600}.miss{color:#b3261e;font-weight:600}section{margin:36px 0;border-top:2px solid #7a1f2b;padding-top:8px}
img{max-width:100%;border:1px solid #ccc;display:block;margin:6px 0 14px}h3{margin:14px 0 2px}.cap{color:#6b645a;font-size:13px}</style></head><body>
<h1>CICT Document Formatter — Phase 2 adaptive enhancement report</h1>
<p>Synthetic Tamil pages (Thirukkural, chapter 1) with exact ground truth. <b>F-measure</b> compares the text recovered by a standard Otsu threshold with the true text (1.000 = perfect). <b>Stroke weight</b> is output text area ÷ true text area (1.00 = exact, &gt;1 bolder). <b>Mean change</b> is the average per-pixel difference from the original (0 = untouched). Each comparison image shows <i>original (left) | processed (right)</i>.</p>
<table><tr><th>Page type</th><th>Detected condition</th><th>Processing chosen</th><th>F before</th><th>F after</th><th>Stroke weight</th><th>Mean change</th><th>Time</th></tr>
${rows.map((r) => `<tr><td>${r.type}</td><td class="${r.expected && r.expected !== r.category ? 'miss' : 'ok'}">${esc(r.label)}</td><td>${esc(r.candidate)}${r.fallback ? ' (fallback)' : ''}</td><td>${r.fBefore.toFixed(3)}</td><td><b>${r.fAfter.toFixed(3)}</b></td><td>${r.weight.toFixed(2)}</td><td>${r.meanChange.toFixed(1)}</td><td>${(r.ms / 1000).toFixed(1)} s</td></tr>`).join('')}
</table>
${rows.map((r) => `<section><h2>${r.type} — ${esc(r.label)}</h2><p class="cap">${r.reasons.map(esc).join(' ')}<br>Chosen: ${esc(r.candidate)}. Candidates tried: ${r.attempts.map((a) => `${esc(a.label)} (${a.pass ? 'passed' : 'rejected'}${a.reasons.length ? ': ' + esc(a.reasons.join('; ')) : ''})`).join(' · ')}</p>
<h3>Full page</h3><img src="img/${r.type}-full.png" alt=""><h3>Normal reading size (50%)</h3><img src="img/${r.type}-reading.png" alt=""><h3>100% zoom</h3><img src="img/${r.type}-100.png" alt=""><h3>200% zoom</h3><img src="img/${r.type}-200.png" alt=""></section>`).join('')}
</body></html>`;
await fs.writeFile(path.join(outDir, 'index.html'), html);
await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify(rows, null, 2));
console.log(`\nReport: ${path.join(outDir, 'index.html')}`);
