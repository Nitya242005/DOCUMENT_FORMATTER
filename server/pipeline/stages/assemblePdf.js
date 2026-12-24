import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
const deflateAsync = promisify(zlib.deflate);
import sharp from 'sharp';
import {
  PDFDocument, PDFRawStream, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
} from 'pdf-lib';
import { layoutPage, prepareImageForPdf } from './imagesToPdf.js';
import { sheetOf } from '../../watermark/pages.js';
import { greyOf } from '../../compression/encode.js';
import { replaceImage } from '../../compression/images.js';
import { config } from '../../config.js';
import { getEnhancerPool } from '../../services/enhancer.js';

/** Marks an image whose lossless form was already searched in full: compression does not redo it. */
export const FULL_LOSSLESS = 'CICTLossless';

/**
 * The enhanced pages in their smallest lossless form, made on the workers a few pages ahead of
 * the one being added (so memory stays bounded and the main thread only writes). Pixels are
 * exactly those of the page; see encodePage.
 */
function pageEncoder(paths, full) {
  const pool = getEnhancerPool();
  const pending = new Map();
  const ahead = Math.max(2, 2 * pool.size);
  let next = 0;
  return async (i) => {
    for (; next < paths.length && next <= i + ahead; next += 1) {
      if (paths[next]) pending.set(next, pool.run({ kind: 'encode-page', path: paths[next], full }).catch((error) => ({ error })));
    }
    const result = await pending.get(i);
    pending.delete(i);
    return result;
  };
}

async function embedEncoded(doc, result, filePath, index) {
  if (!result || result.error) return embedRaster(doc, filePath); // the plain lossless form, as before
  const { encoded, width, height, full } = result;
  const placeholder = PDFRawStream.of(doc.context.obj({ Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ...(full ? { [FULL_LOSSLESS]: 'Full', CICTPage: index } : {}) }), new Uint8Array(0));
  const ref = doc.context.register(placeholder);
  replaceImage(doc.context, ref, placeholder, encoded);
  return { ref, width, height };
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Embed a lossless raster (grey or RGB PNG) as a Flate-compressed image
 * XObject. The pixels go into the PDF exactly as produced (no JPEG step, no
 * resampling), using native zlib for speed.
 */
async function embedRaster(doc, filePath) {
  const { data: samples, info } = await sharp(filePath, { limitInputPixels: false })
    .flatten({ background: '#ffffff' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 && info.channels !== 3) throw new Error(`Unexpected channel count ${info.channels}`);
  // Grey pages arrive with three equal channels; one of them holds everything.
  const data = (info.channels === 3 && greyOf(samples)) || samples;
  const channels = data === samples ? info.channels : 1;
  // The same bytes as deflateSync, made on a background thread: the main thread stays free to
  // hand pages of other PDFs to the workers.
  const compressed = await deflateAsync(data, { level: 6 });
  const dict = doc.context.obj({
    Type: 'XObject',
    Subtype: 'Image',
    Width: info.width,
    Height: info.height,
    ColorSpace: channels === 1 ? 'DeviceGray' : 'DeviceRGB',
    BitsPerComponent: 8,
    Filter: 'FlateDecode',
    Length: compressed.length,
  });
  return { ref: doc.context.register(PDFRawStream.of(dict, compressed)), width: info.width, height: info.height };
}

function drawXObject(page, ref, { x, y, width, height }) {
  const name = page.node.newXObject('Im', ref);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(width, 0, 0, height, x, y), drawObject(name), popGraphicsState());
}

/**
 * Adaptive mode, final step: combine the enhanced pages, in order, into one
 * PDF. Pages set to "Original" are taken from the source unchanged (PDF
 * pages are copied as vector pages; images are embedded as in Phase 1).
 */
export const assemblePdfStage = {
  id: 'assemble-pdf',
  label: 'Building PDF',
  isEnabled: (ctx) => Array.isArray(ctx.enhancedPages) && ctx.enhancedPages.length > 0 && !ctx.document,
  async run(ctx) {
    const doc = await PDFDocument.create();
    doc.setTitle(ctx.title);
    doc.setCreator('CICT Document Formatter');
    doc.setProducer('CICT Document Formatter (pdf-lib)');
    doc.setCreationDate(new Date());
    const sourceDocs = new Map();
    const loadSource = async (p) => {
      if (!sourceDocs.has(p)) sourceDocs.set(p, await PDFDocument.load(await fs.readFile(p), { ignoreEncryption: true, updateMetadata: false }));
      return sourceDocs.get(p);
    };

    const pages = ctx.enhancedPages;
    const rasterOf = (record) => {
      const isPdfSource = record.source.type === 'pdf';
      const useOriginal = record.output.format === 'pdf-page' || (isPdfSource && record.strategy?.id === 'original');
      return !useOriginal && (record.output.format === 'gray-png' || (isPdfSource && record.output.format === 'png')) ? record.output.path : null;
    };
    const paths = pages.map(rasterOf);
    // The long lossless search only pays when the PDF is likely to need compression anyway.
    const pngBytes = (await Promise.all(paths.map((p) => (p ? fs.stat(p).then((s) => s.size, () => 0) : 0)))).reduce((a, b) => a + b, 0);
    const encodeAt = pageEncoder(paths, pngBytes > 0.8 * config.compression.targetBytes);
    for (let i = 0; i < pages.length; i += 1) {
      ctx.throwIfCancelled();
      const record = pages[i];
      ctx.reportProgress(i, pages.length, `Adding page ${i + 1} of ${pages.length}`);
      const isPdfSource = record.source.type === 'pdf';
      const useOriginal = record.output.format === 'pdf-page' || (isPdfSource && record.strategy?.id === 'original');

      if (isPdfSource && useOriginal) {
        const source = await loadSource(record.source.path);
        if (source.isEncrypted && record.files) {
          // A page of a protected PDF cannot be copied out readably: use its lossless image.
          const image = await embedRaster(doc, record.output.path);
          const page = doc.addPage([record.pageWidthPt, record.pageHeightPt]);
          drawXObject(page, image.ref, { x: 0, y: 0, width: record.pageWidthPt, height: record.pageHeightPt });
        } else {
          const [copied] = await doc.copyPages(source, [record.source.pageIndex]);
          doc.addPage(copied);
        }
      } else if (record.output.format === 'gray-png' || (isPdfSource && record.output.format === 'png')) {
        const image = await embedEncoded(doc, await encodeAt(i), record.output.path, i);
        const g = sheetOf(record, image.width, image.height, ctx.options.pageSize);
        const page = doc.addPage([g.pageWidth, g.pageHeight]);
        drawXObject(page, image.ref, { x: g.x, y: g.y, width: g.drawWidth, height: g.drawHeight });
      } else {
        // Original uploaded image, embedded exactly as in Phase 1.
        const file = ctx.inputsById.get(record.sourceFileId);
        const { bytes, format } = await prepareImageForPdf(file);
        const image = format === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
        const g = layoutPage(image.width, image.height, ctx.options.pageSize, file.density);
        const page = doc.addPage([g.pageWidth, g.pageHeight]);
        page.drawImage(image, { x: g.x, y: g.y, width: g.drawWidth, height: g.drawHeight });
      }
      await yieldToEventLoop();
    }

    ctx.reportProgress(pages.length, pages.length, 'Saving PDF');
    const bytes = await doc.save({ useObjectStreams: true });
    const target = path.join(ctx.workDir, 'document.pdf');
    await fs.writeFile(target, bytes);
    ctx.document = { path: target, pages: pages.length };
  },
};
