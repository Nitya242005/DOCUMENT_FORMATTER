import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { rgbaToRgb } from './raster.js';

/**
 * Render PDF pages to RGB rasters with pdf.js (Apache-2.0) and
 * @napi-rs/canvas. Each worker keeps the most recently used document open,
 * since pages of one PDF are usually processed one after another.
 */
const require = createRequire(import.meta.url);
let pdfjsPromise = null;
const loadPdfjs = () => {
  pdfjsPromise ??= import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  return pdfjsPromise;
};

// Decoders and data files shipped with pdf.js. Without the wasm decoders, scans
// stored as CCITT fax, JBIG2 or JPEG 2000 would be drawn as empty pages.
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
const assetDir = (name) => `${path.join(pdfjsDir, name).replaceAll('\\', '/')}/`;
const ASSETS = {
  wasmUrl: assetDir('wasm'),
  cMapUrl: assetDir('cmaps'),
  cMapPacked: true,
  standardFontDataUrl: assetDir('standard_fonts'),
  iccUrl: assetDir('iccs'),
};

let cached = { path: null, doc: null, task: null };

export async function openDocument(pdfPath) {
  if (cached.path === pdfPath) return cached.doc;
  await cached.task?.destroy().catch(() => {});
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await fs.readFile(pdfPath));
  const task = pdfjs.getDocument({ data, verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false, ...ASSETS });
  const doc = await task.promise;
  cached = { path: pdfPath, doc, task };
  return doc;
}

const isEmpty = (rgb) => {
  for (let i = 0; i < rgb.length; i += 1) if (rgb[i] < 250) return false;
  return true;
};

/** True when the page draws at least one image. */
async function drawsImages(page) {
  const { OPS } = await loadPdfjs();
  const imageOps = new Set(Object.entries(OPS).filter(([name]) => /^paint.*Image/.test(name)).map(([, op]) => op));
  const { fnArray } = await page.getOperatorList();
  return fnArray.some((op) => imageOps.has(op));
}

export async function closeCachedDocument() {
  await cached.task?.destroy().catch(() => {});
  cached = { path: null, doc: null, task: null };
}

/**
 * Render one page (0-based) at the given DPI. Returns the raster plus the
 * page's displayed size in points (rotation applied), so the output PDF page
 * can keep exactly the original physical size.
 */
export async function renderPdfPage(pdfPath, pageIndex, dpi, { maxPixels = Infinity } = {}) {
  const doc = await openDocument(pdfPath);
  const page = await doc.getPage(pageIndex + 1);
  try {
    const base = page.getViewport({ scale: 1 });
    let scale = dpi / 72;
    if (base.width * scale * base.height * scale > maxPixels) scale = Math.sqrt(maxPixels / (base.width * base.height));
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));
    const { canvas, context } = doc.canvasFactory.create(width, height);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    await page.render({ canvasContext: context, canvas, viewport, background: 'rgb(255,255,255)' }).promise;
    const rgba = context.getImageData(0, 0, width, height).data;
    const rgb = rgbaToRgb(rgba, width, height);
    doc.canvasFactory.destroy({ canvas, context });
    // pdf.js only warns when it cannot decode an image and leaves it out. Never
    // pass such an empty page on: failing here keeps the original page in the PDF.
    if (isEmpty(rgb) && await drawsImages(page)) throw new Error('the scanned image on this PDF page could not be read, or it is blank');
    return {
      rgb,
      width,
      height,
      density: Math.round(scale * 72),
      limited: scale < dpi / 72,
      pageWidthPt: base.width,
      pageHeightPt: base.height,
    };
  } finally {
    page.cleanup();
  }
}
