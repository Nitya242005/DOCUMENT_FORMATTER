import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { PAGE_SIZES } from '../options.js';

/** PDF viewers reject pages larger than 14,400 pt (200 inches) on a side. */
const MAX_PAGE_POINTS = 14400;
const DEFAULT_DPI = 300;

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Return bytes pdf-lib can embed directly, re-encoding only when necessary:
 * - EXIF-rotated images are physically rotated (PDF ignores EXIF);
 * - CMYK JPEGs are converted to sRGB (avoids inverted colours in some viewers).
 * Upright RGB/greyscale JPEGs are embedded as-is, with zero quality loss.
 */
export async function prepareImageForPdf(page) {
  const needsRotation = (page.exifOrientation ?? 1) !== 1;
  const isCmyk = page.colorSpace === 'cmyk';
  if (!needsRotation && !isCmyk) {
    return { bytes: await fs.readFile(page.path), format: page.type };
  }
  const pipeline = sharp(page.path, { limitInputPixels: false }).rotate().toColourspace('srgb');
  if (page.type === 'jpeg') {
    return { bytes: await pipeline.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer(), format: 'jpeg' };
  }
  return { bytes: await pipeline.png().toBuffer(), format: 'png' };
}

/**
 * Work out page size and image placement. The image is never stretched or
 * cropped: it is scaled uniformly to fit, and centred.
 */
export function layoutPage(imageWidth, imageHeight, pageSizeKey, density) {
  const preset = PAGE_SIZES[pageSizeKey] ?? PAGE_SIZES.a4;
  const landscape = imageWidth > imageHeight;

  if (pageSizeKey === 'original') {
    // Use the image's own DPI when it is plausible for a scan; otherwise assume 300 DPI.
    const dpi = density && density >= 150 ? density : DEFAULT_DPI;
    let width = (imageWidth / dpi) * 72;
    let height = (imageHeight / dpi) * 72;
    const shrink = Math.min(1, MAX_PAGE_POINTS / width, MAX_PAGE_POINTS / height);
    width *= shrink;
    height *= shrink;
    return { pageWidth: width, pageHeight: height, x: 0, y: 0, drawWidth: width, drawHeight: height, landscape };
  }

  const pageWidth = landscape ? preset.height : preset.width;
  const pageHeight = landscape ? preset.width : preset.height;
  const scale = Math.min(pageWidth / imageWidth, pageHeight / imageHeight);
  const drawWidth = imageWidth * scale;
  const drawHeight = imageHeight * scale;
  return {
    pageWidth,
    pageHeight,
    x: (pageWidth - drawWidth) / 2,
    y: (pageHeight - drawHeight) / 2,
    drawWidth,
    drawHeight,
    landscape,
  };
}

/** Phase 1: combine the ordered page images into one PDF, one image per page. */
export const imagesToPdfStage = {
  id: 'images-to-pdf',
  label: 'Building PDF',
  isEnabled: (ctx) => ctx.pages.length > 0 && !ctx.document,
  async run(ctx) {
    const doc = await PDFDocument.create();
    doc.setTitle(ctx.title);
    doc.setCreator('CICT Document Formatter');
    doc.setProducer('CICT Document Formatter (pdf-lib)');
    doc.setCreationDate(new Date());

    const total = ctx.pages.length;
    for (let i = 0; i < total; i += 1) {
      ctx.throwIfCancelled();
      const page = ctx.pages[i];
      ctx.reportProgress(i, total, `Adding page ${i + 1} of ${total}`);
      let image;
      try {
        const { bytes, format } = await prepareImageForPdf(page);
        image = format === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
      } catch (err) {
        const wrapped = new Error(`Could not add "${page.name}" (page ${i + 1}) to the PDF: ${err.message}`);
        wrapped.userFacing = true;
        throw wrapped;
      }
      const layout = layoutPage(image.width, image.height, ctx.options.pageSize, page.density);
      const pdfPage = doc.addPage([layout.pageWidth, layout.pageHeight]);
      pdfPage.drawImage(image, { x: layout.x, y: layout.y, width: layout.drawWidth, height: layout.drawHeight });
      await yieldToEventLoop();
    }

    ctx.reportProgress(total, total, 'Saving PDF');
    const bytes = await doc.save({ useObjectStreams: true });
    const target = path.join(ctx.workDir, 'document.pdf');
    await fs.writeFile(target, bytes);
    ctx.document = { path: target, pages: total };
  },
};
