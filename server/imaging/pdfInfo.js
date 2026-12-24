import fs from 'node:fs/promises';
import { PDFDocument, PDFName, PDFDict, PDFNumber, PDFStream } from 'pdf-lib';
import { isWatermarked } from '../watermark/apply.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Native resolution of each page of a PDF: for scanned PDFs, the pixel
 * density of the largest embedded image (so rendering neither loses nor
 * invents detail). Pages without images (born-digital text) use 300 DPI.
 */
export async function pdfPageDpis(pdfPath) {
  const doc = await PDFDocument.load(await fs.readFile(pdfPath), { ignoreEncryption: true, updateMetadata: false });
  return doc.getPages().map((page) => {
    const { width, height } = page.getSize();
    let best = 0;
    try {
      const xobjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
      for (const [, ref] of xobjects?.entries() ?? []) {
        const obj = doc.context.lookup(ref);
        if (!(obj instanceof PDFStream)) continue;
        if (obj.dict.get(PDFName.of('Subtype'))?.toString() !== '/Image') continue;
        const w = obj.dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() ?? 0;
        const h = obj.dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() ?? 0;
        // Orientation-independent: long side of image over long side of page.
        best = Math.max(best, (Math.max(w, h) / Math.max(width, height)) * 72);
      }
    } catch {
      best = 0;
    }
    return best > 0 ? Math.round(clamp(best, 150, 600)) : 300;
  });
}

/** For every page: does it already carry our watermark? */
export async function pdfWatermarked(pdfPath) {
  const doc = await PDFDocument.load(await fs.readFile(pdfPath), { ignoreEncryption: true, updateMetadata: false });
  return doc.getPages().map(isWatermarked);
}
