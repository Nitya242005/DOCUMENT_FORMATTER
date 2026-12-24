import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { config } from '../config.js';
import { sniffType, typeForExtension, typeInfo, isAcceptedExtension, extensionOf, FILE_KINDS } from '../utils/fileTypes.js';
import { badRequest, unsupported, unprocessable } from '../utils/errors.js';

/** EXIF orientations 5-8 rotate the image by 90 degrees, swapping width and height. */
export const swapsAxes = (orientation) => orientation >= 5 && orientation <= 8;

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function readHead(filePath, bytes = 1024) {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function inspectPdf(filePath, displayName) {
  const bytes = await fs.readFile(filePath);
  const warnings = [];
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypted/i.test(err.message)) { // pdf-lib's error class cannot be recognised with instanceof
      // Owner-password (permission-restricted) PDFs are common and still open
      // in every viewer, so accept them; the original bytes are kept untouched.
      try {
        doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
        warnings.push('This PDF is encrypted or permission-protected. Use adaptive enhancement, or switch the watermark off to get an exact copy.');
      } catch {
        throw unprocessable('CORRUPTED_PDF', `"${displayName}" is encrypted and could not be read.`);
      }
    } else {
      throw unprocessable('CORRUPTED_PDF', `"${displayName}" appears to be corrupted or is not a readable PDF.`);
    }
  }

  let pages;
  try {
    pages = doc.getPages();
    // Touch every page's geometry: a damaged page tree fails here rather than later.
    for (const page of pages) {
      const { width, height } = page.getSize();
      if (!(width > 0 && height > 0)) throw new Error('invalid page size');
    }
  } catch {
    throw unprocessable('CORRUPTED_PDF', `"${displayName}" has a damaged page structure and cannot be processed.`);
  }
  if (pages.length === 0) {
    throw unprocessable('CORRUPTED_PDF', `"${displayName}" does not contain any pages.`);
  }
  if (!bytes.subarray(Math.max(0, bytes.length - 2048)).toString('latin1').includes('%%EOF')) {
    warnings.push('The PDF looks truncated (no end-of-file marker), but its pages could be read.');
  }

  const first = pages[0].getSize();
  return {
    pages: pages.length,
    width: Math.round(first.width),
    height: Math.round(first.height),
    orientation: first.width > first.height ? 'landscape' : 'portrait',
    encrypted: doc.isEncrypted,
    warnings,
  };
}

async function inspectImage(filePath, displayName, sniffed, thumbPath) {
  let meta;
  try {
    meta = await sharp(filePath, { limitInputPixels: false }).metadata();
  } catch {
    throw unprocessable('CORRUPTED_IMAGE', `"${displayName}" could not be read. The image may be corrupted.`);
  }
  if (meta.format !== sniffed) {
    throw unprocessable('CORRUPTED_IMAGE', `"${displayName}" is not a valid ${sniffed.toUpperCase()} image.`);
  }
  if (!meta.width || !meta.height) {
    throw unprocessable('CORRUPTED_IMAGE', `"${displayName}" has no readable dimensions.`);
  }
  if (sniffed === 'tiff' && (meta.pages ?? 1) > 1) {
    throw unprocessable('MULTIPAGE_TIFF', `"${displayName}" contains ${meta.pages} pages. Only single-page TIFF images are supported: please save each page as its own .tif file, or convert the file to a PDF.`);
  }

  // Decoding the full image for the thumbnail doubles as an integrity check:
  // truncated or damaged image data fails here.
  try {
    await sharp(filePath, { limitInputPixels: false, failOn: 'error' })
      .rotate()
      .resize({ width: config.thumbnails.width, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: config.thumbnails.quality })
      .toFile(thumbPath);
  } catch {
    throw unprocessable('CORRUPTED_IMAGE', `"${displayName}" is damaged or incomplete and cannot be used.`);
  }

  const orientationTag = meta.orientation ?? 1;
  const width = swapsAxes(orientationTag) ? meta.height : meta.width;
  const height = swapsAxes(orientationTag) ? meta.width : meta.height;
  if (sniffed === 'tiff') return { pages: 1, ...(await tiffWorkingCopy(filePath, displayName, meta, width, height)) };
  return {
    pages: 1,
    width,
    height,
    orientation: width > height ? 'landscape' : 'portrait',
    exifOrientation: orientationTag,
    colorSpace: meta.space,
    density: meta.density ?? null,
    warnings: [],
  };
}

/**
 * TIFF scans are read once and kept as a lossless PNG working copy: the same pixels, bit depth
 * and resolution (DPI), with the orientation tag applied. PDF files cannot hold TIFF data, and
 * browsers cannot show it, so every later step (enhancement, review, PDF, compression) works
 * on this copy exactly as on an uploaded PNG. Only CMYK TIFFs are converted to sRGB, as CMYK
 * JPEGs are when they are put in a PDF.
 */
async function tiffWorkingCopy(filePath, displayName, meta, width, height) {
  const workingPath = `${filePath}.png`;
  try {
    let pipeline = sharp(filePath, { limitInputPixels: false, failOn: 'error' }).rotate();
    const colour = meta.space === 'cmyk' || (meta.channels ?? 1) >= 3;
    // 16-bit scans stay 16-bit (PNG would otherwise be written with 8 bits per sample).
    if (meta.depth === 'ushort') pipeline = pipeline.toColourspace(colour ? 'rgb16' : 'grey16');
    else if (meta.space === 'cmyk') pipeline = pipeline.toColourspace('srgb');
    if (meta.density) pipeline = pipeline.withMetadata({ density: meta.density });
    await pipeline.png({ compressionLevel: 6 }).toFile(workingPath);
  } catch {
    await fs.rm(workingPath, { force: true });
    throw unprocessable('CORRUPTED_IMAGE', `"${displayName}" is damaged or incomplete and cannot be used.`);
  }
  return {
    width,
    height,
    orientation: width > height ? 'landscape' : 'portrait',
    exifOrientation: 1,
    colorSpace: meta.space === 'cmyk' ? 'srgb' : meta.space,
    density: meta.density ?? null,
    sourceFormat: 'tiff',
    workingPath,
    warnings: [],
  };
}

/**
 * Validate an uploaded file on disk and describe it. Throws an AppError with
 * a user-facing message if the file is unsupported, too large or unreadable.
 */
export async function inspectUpload({ filePath, displayName, size, thumbPath }) {
  if (!isAcceptedExtension(displayName)) {
    const ext = extensionOf(displayName) || 'without an extension';
    throw unsupported(`"${displayName}" is not supported (${ext}). Only PDF, JPG, JPEG and PNG files and TIF/TIFF images are accepted.`);
  }
  if (size === 0) throw badRequest('EMPTY_FILE', `"${displayName}" is empty (0 bytes).`);

  const sniffed = sniffType(await readHead(filePath));
  const claimed = typeForExtension(displayName);
  if (!sniffed) {
    throw unsupported(`"${displayName}" is not a real PDF, JPG, PNG or TIFF file. Its contents do not match its extension.`);
  }
  if (sniffed !== claimed) {
    const sameKind = typeInfo(sniffed).kind === typeInfo(claimed).kind;
    if (!sameKind) {
      throw unsupported(`"${displayName}" has a ${extensionOf(displayName)} extension but is actually a ${sniffed.toUpperCase()} file. Please rename it correctly.`);
    }
    // e.g. a PNG saved with a .jpg extension: harmless, trust the content.
  }

  const info = typeInfo(sniffed);

  const details = info.kind === FILE_KINDS.PDF
    ? await inspectPdf(filePath, displayName)
    : await inspectImage(filePath, displayName, sniffed, thumbPath);

  // A TIFF continues as its PNG working copy (see tiffWorkingCopy).
  if (details.workingPath) return { kind: info.kind, type: 'png', mime: 'image/png', ...details };
  return { kind: info.kind, type: sniffed, mime: info.mime, ...details };
}
