import { closeCachedDocument, openDocument, renderPdfPage } from '../imaging/pdfRenderer.js';
import { findFreeSpace } from './freeSpace.js';
import { TEXT_WIDTH, WATERMARK_TEXT, usual } from './layout.js';

/** Worker task: find the free space on pages of a PDF, as they are displayed. null: unreadable here. */
export async function pdfFreeSpace({ path, pages }) {
  const out = [];
  try {
    for (const pageIndex of pages) {
      try {
        const doc = await openDocument(path);
        const { width, height } = (await doc.getPage(pageIndex + 1)).getViewport({ scale: 1 });
        const dpi = Math.min(300, Math.max(150, (72 * 30) / usual(width, height).size));
        const r = await renderPdfPage(path, pageIndex, dpi, { maxPixels: 60_000_000 });
        out.push(await findFreeSpace({ data: r.rgb, width: r.width, height: r.height, channels: 3 },
          { pageWidth: width, pageHeight: height, x: 0, y: 0, drawWidth: width, drawHeight: height }));
      } catch {
        out.push(null);
      }
    }
  } finally {
    await closeCachedDocument();
  }
  return out;
}

/**
 * Worker task: read a finished PDF back and look for the watermark. For every page the
 * list of places where it was found, as shares of the displayed page.
 */
export async function findWatermarks({ path }) {
  try {
    const doc = await openDocument(path);
    const out = [];
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const view = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      out.push(items.filter((t) => t.str?.replace(/\s+/g, ' ').trim() === WATERMARK_TEXT).map((t) => {
        const [a, b, , , e, f] = t.transform;
        const [x, y] = view.convertToViewportPoint(e, f);
        const [x2, y2] = view.convertToViewportPoint(e + a, f + b);
        return { x: x / view.width, y: 1 - y / view.height, width: ((x2 - x) * TEXT_WIDTH) / view.width, level: Math.abs(y2 - y) < 0.01 * Math.abs(x2 - x) };
      }));
      page.cleanup();
    }
    return out;
  } finally {
    await closeCachedDocument();
  }
}
