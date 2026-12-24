import zlib from 'node:zlib';
import sharp from 'sharp';
import { decodeJbig2 } from './jbig2.js';
import { undoPng } from './rows.js';

/** Read stored image data back and prove that every pixel is the same as before. */

/** Fax data (Group 4) decoded by libtiff: the data in a minimal TIFF file. Resolves with packed rows, white = 1. */
export async function decodeG4(data, width, height) {
  const entries = [[256, 4, width], [257, 4, height], [258, 3, 1], [259, 3, 4], [262, 3, 0], [273, 4, 8], [277, 3, 1], [278, 4, height], [279, 4, data.length]];
  const at = Buffer.alloc(4);
  at.writeUInt32LE(8 + data.length + (data.length & 1));
  const directory = Buffer.alloc(2 + 12 * entries.length + 4);
  directory.writeUInt16LE(entries.length);
  entries.forEach(([tag, type, value], i) => {
    directory.writeUInt16LE(tag, 2 + 12 * i);
    directory.writeUInt16LE(type, 4 + 12 * i);
    directory.writeUInt32LE(1, 6 + 12 * i);
    if (type === 3) directory.writeUInt16LE(value, 10 + 12 * i);
    else directory.writeUInt32LE(value, 10 + 12 * i);
  });
  const tiff = Buffer.concat([Buffer.from('II*\0', 'latin1'), at, data, Buffer.alloc(data.length & 1), directory]);
  const samples = await sharp(tiff, { limitInputPixels: false }).toColourspace('b-w').raw().toBuffer();
  if (samples.length !== width * height) throw new Error('The fax data could not be read');
  const stride = (width + 7) >> 3;
  const bits = Buffer.alloc(stride * height);
  for (let y = 0, i = 0; y < height; y += 1) for (let x = 0; x < width; x += 1, i += 1) if (samples[i]) bits[y * stride + (x >> 3)] |= 128 >> (x & 7);
  return bits;
}

/** The unused bits at the end of a row mean nothing. */
function samePacked(a, b, width, height) {
  const stride = (width + 7) >> 3;
  const last = (0xff00 >> (((width - 1) & 7) + 1)) & 255;
  if (a.length < stride * height || b.length < stride * height) return false;
  for (let y = 0; y < height; y += 1) {
    const end = (y + 1) * stride - 1;
    if (a.compare(b, y * stride, end, y * stride, end) !== 0 || ((a[end] ^ b[end]) & last)) return false;
  }
  return true;
}

/**
 * Does the encoded image return exactly `samples`? They are packed rows when `bits` is 1,
 * else 8 bits each, with `channels` values per pixel.
 */
export async function returnsSame(encoded, samples, { width, height, channels, bits = 8 }) {
  const { filter, data, palette } = encoded;
  if (filter === 'jpeg') return false; // proven where it is made, see recodeJpeg
  let rows;
  if (filter === 'g4') rows = await decodeG4(data, width, height);
  else if (filter === 'jbig2') rows = decodeJbig2(data, width, height);
  else {
    rows = zlib.inflateSync(data);
    if (encoded.predictor) rows = undoPng(rows, width * encoded.predictor.colors, height, encoded.predictor.colors);
  }
  if (bits === 1) return samePacked(rows, samples, width, height);
  // What a PDF reader makes of the stored numbers: grey, or red, green and blue.
  const stored = encoded.space === 'rgb' ? 3 : encoded.space === 'keep' ? channels : 1;
  if (stored === channels && encoded.bits === 8 && !palette) return rows.length === samples.length && rows.equals(samples);
  if (stored === 3) return false;
  const mask = (1 << encoded.bits) - 1;
  const stride = Math.ceil((width * encoded.bits) / 8);
  if (rows.length < stride * height || samples.length !== width * height * channels) return false;
  const colours = palette?.base === 'rgb';
  if (colours && channels !== 3) return false;
  for (let y = 0, o = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = x * encoded.bits;
      const code = (rows[y * stride + (at >> 3)] >> (8 - encoded.bits - (at & 7))) & mask;
      for (let c = 0; c < channels; c += 1, o += 1) {
        const value = colours ? palette.values[3 * code + c] : palette ? palette.values[code] : Math.round((code * 255) / mask);
        if (samples[o] !== value) return false;
      }
    }
  }
  return true;
}
