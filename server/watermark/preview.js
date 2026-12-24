import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { FONT_PATH, OPACITY, TONES, WATERMARK_TEXT } from './layout.js';

const FAMILY = 'CICT Watermark';

/** Size in pixels of the whole PDF page when the page image keeps its own pixels. */
export function frameOf(sheet, imageWidth) {
  const scale = imageWidth / sheet.drawWidth;
  return { scale, width: Math.max(1, Math.round(sheet.pageWidth * scale)), height: Math.max(1, Math.round(sheet.pageHeight * scale)) };
}

/** The watermark as a transparent picture: { input, left, top }. */
function watermarkLayer({ box, tone }, sheet, scale, width, height) {
  if (!GlobalFonts.has(FAMILY)) GlobalFonts.registerFromPath(FONT_PATH, FAMILY);
  const size = box.size * scale;
  const pad = Math.ceil(0.3 * size);
  const x = box.x * scale;
  const baseline = (sheet.pageHeight - box.y) * scale;
  const left = Math.max(0, Math.floor(x - pad));
  const top = Math.max(0, Math.floor(baseline - size));
  const canvas = createCanvas(Math.min(width - left, Math.ceil(box.width * scale + 2 * pad)), Math.min(height - top, Math.ceil(1.3 * size)));
  const c = canvas.getContext('2d');
  const v = Math.round(255 * TONES[tone].grey);
  c.fontKerning = 'none';
  c.font = `${size}px "${FAMILY}"`;
  c.fillStyle = `rgba(${v}, ${v}, ${v}, ${OPACITY})`;
  c.fillText(WATERMARK_TEXT, x - left, baseline - top);
  return { input: canvas.toBuffer('image/png'), left, top };
}

/**
 * Picture of the final PDF page: the page image with its own pixels on a sheet of the
 * chosen size, and the watermark with the same font, place, size and tone as in the PDF.
 * `side`: reduce to a preview of this size; otherwise full resolution.
 */
export async function renderFinalPage({ imagePath, imageWidth, imageHeight, sheet, plan, side, target }) {
  const frame = frameOf(sheet, imageWidth);
  const left = Math.max(0, Math.round(sheet.x * frame.scale));
  const top = Math.max(0, Math.round((sheet.pageHeight - sheet.y - sheet.drawHeight) * frame.scale));
  const image = await sharp(imagePath, { limitInputPixels: false }).rotate().flatten({ background: '#ffffff' })
    .resize(imageWidth, imageHeight, { fit: 'fill' }) // no change unless the page was processed at a reduced size
    .extend({ left, top, right: Math.max(0, frame.width - left - imageWidth), bottom: Math.max(0, frame.height - top - imageHeight), background: '#ffffff' })
    .toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = image.info;
  const layers = plan?.box ? [watermarkLayer(plan, sheet, frame.scale, width, height)] : [];
  const page = await sharp(image.data, { raw: { width, height, channels }, limitInputPixels: false }).composite(layers).raw().toBuffer({ resolveWithObject: true });
  const out = sharp(page.data, { raw: { width, height, channels: page.info.channels }, limitInputPixels: false }).removeAlpha();
  const partial = `${target}.${randomUUID()}.tmp`; // two requests may ask for the same picture at once
  if (side) await out.resize(side, side, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toFile(partial);
  else await out.png({ compressionLevel: 2 }).toFile(partial);
  await fs.rename(partial, target).catch(() => fs.rm(partial, { force: true }));
}
