import zlib from 'node:zlib';
import sharp from 'sharp';
import { PDFDocument, PDFRawStream, StandardFonts, concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState } from 'pdf-lib';
import { encodeG4 } from '../../server/compression/ccitt.js';
import { pageImage } from './watermarkPages.js';

export const A4 = [595.28, 841.89];

/** Repeatable pseudo-random numbers from 0 to 1. */
export function randomSource(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 1 | s) + 0x6d2b79f5) >>> 0;
    const t = Math.imul(s ^ (s >>> 7), 61 | s) ^ s;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pixels of a Tamil test page: { data, width, height, channels }.
 *   kind  'bw'      black and white only
 *         'grey'    dark text on even paper, soft letter edges
 *         'grain'   the same on paper with fine grain (`grain`: strength)
 *         'photo'   text around a picture with smooth shades
 *         'colour'  coloured paper and a coloured picture
 *         'static'  random values: nothing can be saved here without visible loss
 */
export async function pixels({ kind = 'grey', width = 1240, height = 1754, grain = 5, seed = 1, bottom = 'pageNumber' } = {}) {
  const random = randomSource(seed);
  if (kind === 'static') return { data: Buffer.from(Uint8Array.from({ length: width * height * 3 }, () => random() * 256)), width, height, channels: 3 };
  const text = await sharp(await pageImage({ width, height, bottom }), { limitInputPixels: false }).toColourspace('b-w').raw().toBuffer();
  const channels = kind === 'colour' ? 3 : 1;
  const data = Buffer.alloc(width * height * channels);
  const [cx, cy, r] = [0.66 * width, 0.5 * height, 0.16 * width];
  for (let y = 0, i = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1, i += 1) {
      let v = text[i];
      if (kind === 'bw') v = v < 140 ? 0 : 255;
      if (kind === 'grain') v = Math.max(0, Math.min(255, v - 12 + (random() + random() - 1) * grain));
      const inPicture = (kind === 'photo' || kind === 'colour') && Math.hypot(x - cx, y - cy) < r;
      if (inPicture) v = 128 + 90 * Math.sin(x / 37) * Math.cos(y / 53) + (random() - 0.5) * 6;
      if (channels === 1) data[i] = v;
      else {
        data[3 * i] = inPicture ? v : v * 0.97;
        data[3 * i + 1] = inPicture ? 0.7 * v + 20 : v * 0.92;
        data[3 * i + 2] = inPicture ? 255 - v : v * 0.8;
      }
    }
  }
  return { data, width, height, channels };
}

/** Packed one-bit rows of a black-and-white page. */
export function packBits({ data, width, height }) {
  const stride = (width + 7) >> 3;
  const bits = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) if (data[y * width + x] > 127) bits[y * stride + (x >> 3)] |= 128 >> (x & 7);
  return bits;
}

/**
 * A PDF with one image per page. Each page: { ...pixels, size?, rotate?, store?, as?, text? }.
 *   store  'flate' (default), 'none', 'jpeg' (`quality`) or 'g4'
 *   as     'rgb': grey pixels saved in colour, as many scanners do
 */
export async function imagePdf(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (const p of pages) {
    let { data, channels } = p;
    if (p.as === 'rgb' && channels === 1) {
      const rgb = Buffer.alloc(data.length * 3);
      for (let i = 0; i < data.length; i += 1) rgb[3 * i] = rgb[3 * i + 1] = rgb[3 * i + 2] = data[i];
      data = rgb;
      channels = 3;
    }
    const dict = { Type: 'XObject', Subtype: 'Image', Width: p.width, Height: p.height, ColorSpace: channels === 1 ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8 };
    if (p.store === 'jpeg') {
      data = await sharp(data, { raw: { width: p.width, height: p.height, channels }, limitInputPixels: false }).toColourspace(channels === 1 ? 'b-w' : 'srgb').jpeg({ quality: p.quality ?? 95, chromaSubsampling: '4:4:4' }).toBuffer();
      dict.Filter = 'DCTDecode';
    } else if (p.store === 'g4') {
      data = encodeG4(packBits(p), p.width, p.height);
      Object.assign(dict, { Filter: 'CCITTFaxDecode', BitsPerComponent: 1, DecodeParms: { K: -1, Columns: p.width, Rows: p.height } });
    } else if (p.store !== 'none') {
      data = zlib.deflateSync(data, { level: 1 });
      dict.Filter = 'FlateDecode';
    }
    const ref = doc.context.register(PDFRawStream.of(doc.context.obj({ ...dict, Length: data.length }), new Uint8Array(data)));
    const [w, h] = p.size ?? A4;
    const page = doc.addPage([w, h]);
    const name = page.node.newXObject('Im', ref);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(w, 0, 0, h, 0, 0), drawObject(name), popGraphicsState());
    if (p.text) page.drawText(p.text, { x: 0.12 * w, y: 0.9 * h, size: 14, font });
    if (p.rotate) page.node.set(doc.context.obj({ Rotate: 0 }).keys()[0], doc.context.obj(p.rotate));
  }
  return Buffer.from(await doc.save());
}
