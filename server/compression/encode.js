import zlib from 'node:zlib';
import { compressJpegSync, losslessCompressPngSync } from '@napi-rs/image';
import sharp from 'sharp';
import { encodeG4 } from './ccitt.js';
import { withoutProfiles } from './images.js';
import { encodeJbig2 } from './jbig2.js';

/**
 * Ways to store the samples of an image in a PDF. An encoded image is
 * (`sameData`: a JPEG with the same coefficients, whose decoding parameters stay)
 *   { data, method, filter: 'flate' | 'g4' | 'jbig2' | 'jpeg', bits, space: 'gray' | 'rgb' | 'palette' | 'keep', palette?, predictor? }
 * `palette`: { base: 'gray' | 'rgb', values }, the tones or colours in the order of their numbers.
 */
const deflate = (data, level = 9) => zlib.deflateSync(data, { level, memLevel: 9 });

/** One bit per sample, rows padded to whole bytes; `bitOf[v]` is the bit of sample v. */
function pack(samples, width, height, bits, codeOf) {
  const stride = Math.ceil((width * bits) / 8);
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    let i = y * width;
    let o = y * stride;
    let acc = 0;
    let n = 0;
    for (let x = 0; x < width; x += 1, i += 1) {
      acc = (acc << bits) | codeOf[samples[i]];
      n += bits;
      if (n === 8) {
        out[o] = acc;
        o += 1;
        acc = 0;
        n = 0;
      }
    }
    if (n) out[o] = acc << (8 - n);
  }
  return out;
}

/**
 * Flate with the PNG filter searched row by row (oxipng). Only the bytes are taken from the
 * PNG file; a PDF reader undoes them with predictor 15. Null when the result has another form.
 */
async function searchedFlate(samples, width, height, channels) {
  const png = await sharp(samples, { raw: { width, height, channels }, limitInputPixels: false })
    .toColourspace(channels === 1 ? 'b-w' : 'srgb').png({ compressionLevel: 1, adaptiveFiltering: false }).toBuffer();
  const out = losslessCompressPngSync(png, { bitDepthReduction: false, colorTypeReduction: false, paletteReduction: false, interlace: false, strip: true });
  const parts = [];
  for (let i = 8; i + 12 <= out.length;) {
    const size = out.readUInt32BE(i);
    const type = out.toString('latin1', i + 4, i + 8);
    const body = out.subarray(i + 8, i + 8 + size);
    // 8 bits per sample, grey (0) or colour (2), not interlaced: anything else could not be read back.
    if (type === 'IHDR' && !(body.readUInt32BE(0) === width && body.readUInt32BE(4) === height && body[8] === 8 && body[9] === (channels === 1 ? 0 : 2) && body[12] === 0)) return null;
    if (type === 'IDAT') parts.push(body);
    i += 12 + size;
  }
  return { data: Buffer.concat(parts), predictor: { colors: channels, columns: width } };
}

/** PNG row filters 1 (left), 2 (above) or 4 (Paeth). */
function rowFilter(samples, width, height, channels, type) {
  const stride = width * channels;
  const out = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0, o = 0; y < height; y += 1) {
    out[o] = type;
    o += 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1, o += 1) {
      const a = x >= channels ? samples[row + x - channels] : 0;
      const b = y ? samples[row + x - stride] : 0;
      let guess = type === 1 ? a : b;
      if (type === 4) {
        const c = y && x >= channels ? samples[row + x - stride - channels] : 0;
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        guess = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[o] = (samples[row + x] - guess) & 255;
    }
  }
  return out;
}

/** The best Flate form of 8-bit samples. `quick`: without the long search. */
async function flateBytes(samples, width, height, channels, quick = false) {
  const found = [simpleFlate(samples, width, height, channels)];
  if (!quick) found.push(await searchedFlate(samples, width, height, channels).catch(() => null));
  return smaller(found);
}

/** One filter for the whole page, chosen on a band from its middle. */
function simpleFlate(samples, width, height, channels) {
  const rows = Math.min(height, 256);
  const from = Math.floor((height - rows) / 2);
  const band = samples.subarray(from * width * channels, (from + rows) * width * channels);
  let best = { type: 0, size: deflate(band, 6).length };
  for (const type of [1, 2, 4]) {
    const size = deflate(rowFilter(band, width, rows, channels, type), 6).length;
    if (size < 0.98 * best.size) best = { type, size };
  }
  const plain = { data: deflate(samples) };
  if (!best.type) return plain;
  const filtered = { data: deflate(rowFilter(samples, width, height, channels, best.type)), predictor: { colors: channels, columns: width } };
  return filtered.data.length < plain.data.length ? filtered : plain; // the rest of the page may be different
}

/**
 * A rough size of the best Flate form, from three bands of the page (top, middle, bottom) and
 * a fast compression level. Only used to skip a search that cannot win: never to choose a form.
 */
export function roughFlateSize(samples, { width, height, channels }) {
  const grey = channels === 3 ? greyOf(samples) : null;
  const data = grey ?? samples;
  const ch = grey ? 1 : channels;
  const rows = Math.min(height, 128);
  let packed = 0;
  let seen = 0;
  for (const at of [0.2, 0.5, 0.8]) {
    const from = Math.min(height - rows, Math.max(0, Math.floor(height * at - rows / 2)));
    const band = data.subarray(from * width * ch, (from + rows) * width * ch);
    let best = deflate(band, 1).length;
    for (const type of [1, 2, 4]) best = Math.min(best, deflate(rowFilter(band, width, rows, ch, type), 1).length);
    packed += best;
    seen += rows;
    if (rows === height) break;
  }
  return (packed * height) / seen;
}

const smaller = (list) => list.filter(Boolean).reduce((a, b) => (b.data.length < a.data.length ? b : a));

/** One-bit rows, stored without loss. */
export function encodeBits(bits, width, height, space = 'gray') {
  const coded = smaller([
    { data: encodeG4(bits, width, height), filter: 'g4', bits: 1, space, method: 'CCITT Group 4' },
    { data: encodeJbig2(bits, width, height), filter: 'jbig2', bits: 1, space, method: 'JBIG2, every pixel exact' },
  ]);
  // On scanned text Flate is far behind; the slow, strongest Flate is only tried when a fast one
  // comes within reach (it is never half the size of the fast one).
  const fast = deflate(bits, 1);
  if (fast.length > 2 * coded.data.length) return coded;
  return smaller([coded, { data: deflate(bits), filter: 'flate', bits: 1, space, method: 'Flate, 1 bit' }]);
}

/** Grey samples if all three channels are equal, else null. */
export function greyOf(rgb) {
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i] !== rgb[i + 1] || rgb[i] !== rgb[i + 2]) return null;
  const out = Buffer.allocUnsafe(rgb.length / 3);
  for (let i = 0, o = 0; o < out.length; i += 3, o += 1) out[o] = rgb[i];
  return out;
}

/** The colours of an RGB image with at most 256 of them, and the number of each pixel's colour; else null. */
function fewColours(rgb) {
  const numbers = new Map();
  const values = [];
  const codes = Buffer.allocUnsafe(rgb.length / 3);
  let last = -1;
  let code = 0;
  for (let i = 0, o = 0; i < rgb.length; i += 3, o += 1) {
    const colour = (rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2];
    if (colour !== last) {
      last = colour;
      code = numbers.get(colour);
      if (code === undefined) {
        if (numbers.size === 256) return null;
        code = numbers.size;
        numbers.set(colour, code);
        values.push(rgb[i], rgb[i + 1], rgb[i + 2]);
      }
    }
    codes[o] = code;
  }
  return { values, codes };
}

/**
 * Store 8-bit samples without losing anything: every reader gets back exactly the same
 * values. `exact`: keep the colour space (it is not a plain device colour space).
 * `quick`: a fast answer, for finding out whether the full search is worthwhile.
 */
export async function encodeLossless(samples, { width, height, channels }, { exact = false, quick = false } = {}) {
  if (exact) return { ...await flateBytes(samples, width, height, channels, quick), filter: 'flate', bits: 8, space: 'keep', method: 'Flate' };
  if (channels === 3) {
    const grey = greyOf(samples);
    if (grey) return encodeLossless(grey, { width, height, channels: 1 }, { quick });
    const few = fewColours(samples);
    return smaller([
      { ...await flateBytes(samples, width, height, 3, quick), filter: 'flate', bits: 8, space: 'rgb', method: 'Flate, colour' },
      few && { ...await flateBytes(few.codes, width, height, 1, quick), filter: 'flate', bits: 8, space: 'palette', palette: { base: 'rgb', values: few.values }, method: `Flate, ${few.values.length / 3} colours` },
    ]);
  }
  const used = new Uint8Array(256);
  for (let i = 0; i < samples.length; i += 1) used[samples[i]] = 1;
  const levels = [];
  for (let v = 0; v < 256; v += 1) if (used[v]) levels.push(v);
  const numbered = levels.length <= 224 && !quick; // see below; the long search is done once, for the better form
  const plainGrey = { ...await flateBytes(samples, width, height, 1, numbered || quick), filter: 'flate', bits: 8, space: 'gray', method: 'Flate, grey' };
  const palette = { base: 'gray', values: levels };
  if (levels.length <= 16) {
    // Few tones: a palette of 1, 2 or 4 bits holds every one of them exactly.
    const bits = levels.length <= 2 ? 1 : levels.length <= 4 ? 2 : 4;
    const plain = levels.every((v) => v === 0 || v === 255);
    const codeOf = new Uint8Array(256);
    if (plain) codeOf[255] = 1;
    else levels.forEach((v, i) => { codeOf[v] = i; });
    const packed = pack(samples, width, height, bits, codeOf);
    const colour = plain ? { space: 'gray' } : { space: 'palette', palette };
    if (bits === 1) return { ...encodeBits(packed, width, height), ...colour };
    return smaller([
      { data: deflate(packed), filter: 'flate', bits, ...colour, method: `Flate, ${levels.length} grey tones` },
      plainGrey,
    ]);
  }
  if (!numbered) return plainGrey;
  // Tones that are not used leave gaps; numbered one after the other the rest is easier to predict.
  const codeOf = new Uint8Array(256);
  levels.forEach((v, i) => { codeOf[v] = i; });
  const codes = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < codes.length; i += 1) codes[i] = codeOf[samples[i]];
  return smaller([
    plainGrey,
    { ...await flateBytes(codes, width, height, 1), filter: 'flate', bits: 8, space: 'palette', palette, method: `Flate, ${levels.length} grey tones` },
  ]);
}

/** The parts of a JPEG file that say how it is decoded: { frame, tables, scans, adobe }. */
function jpegFacts(jpeg) {
  const tables = {};
  const facts = { frame: null, adobe: null, start: null };
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  for (let i = 2; i + 4 <= jpeg.length;) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    const size = jpeg.readUInt16BE(i + 2);
    const body = jpeg.subarray(i + 4, i + 2 + size);
    if (marker === 0xda) break;
    if (marker === 0xdb) {
      for (let p = 0; p < body.length;) {
        const wide = body[p] >> 4;
        const values = [];
        for (let k = 0; k < 64; k += 1) values.push(wide ? body.readUInt16BE(p + 1 + 2 * k) : body[p + 1 + k]);
        tables[body[p] & 15] = values.join();
        p += 1 + (wide ? 128 : 64);
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) facts.frame = body;
    else if (marker === 0xee && body.toString('latin1', 0, 5) === 'Adobe') facts.adobe = jpeg.subarray(i, i + 2 + size);
    i += 2 + size;
  }
  if (!facts.frame) return null;
  // Size, sampling and quantisation of every component.
  const { frame } = facts;
  const parts = [frame.toString('hex', 0, 6)];
  for (let i = 6; i + 2 < frame.length; i += 3) parts.push(`${frame[i]}:${frame[i + 1]}:${tables[frame[i + 2]]}`);
  return { ...facts, key: parts.join('|'), transform: facts.adobe ? facts.adobe[15] : null };
}

/**
 * Write a JPEG again with the same coefficients: only the entropy coding changes (optimised
 * progressive scans, as jpegtran does it), so any decoder returns exactly the same pixels.
 * Resolves with the new file, or null unless this is proven for the result.
 */
export async function recodeJpeg(jpeg) {
  const before = jpegFacts(jpeg);
  if (!before) return null;
  let out = withoutProfiles(compressJpegSync(jpeg, { quality: 100, optimizeScans: true }));
  let after = jpegFacts(out);
  if (!after || after.key !== before.key) return null;
  if (before.adobe && !after.adobe) {
    // This mark says how the colours are stored; it must stay.
    out = Buffer.concat([out.subarray(0, 2), before.adobe, out.subarray(2)]);
    after = jpegFacts(out);
  }
  if (after.transform !== before.transform) return null;
  const [a, b] = await Promise.all([withoutProfiles(jpeg), out].map((data) => sharp(data, { limitInputPixels: false }).raw().toBuffer({ resolveWithObject: true })));
  return a.info.channels === b.info.channels && a.data.equals(b.data) ? out : null;
}

/**
 * Fewer grey tones, without dithering: black, white and every edge stay where they are,
 * and no pixel moves by more than half a step. The tones are placed where the page has
 * its pixels (Lloyd's method), and the extremes are kept exactly.
 */
export function reduceTones(samples, count) {
  const histogram = new Float64Array(256);
  for (let i = 0; i < samples.length; i += 1) histogram[samples[i]] += 1;
  let lo = 0;
  let hi = 255;
  while (!histogram[lo]) lo += 1;
  while (!histogram[hi]) hi -= 1;
  const step = (hi - lo) / (count - 1);
  let levels = Array.from({ length: count }, (_, i) => lo + i * step);
  const nearest = new Uint8Array(256);
  const assign = () => {
    for (let v = 0, k = 0; v < 256; v += 1) {
      while (k < count - 1 && Math.abs(levels[k + 1] - v) <= Math.abs(levels[k] - v)) k += 1;
      nearest[v] = k;
    }
  };
  for (let round = 0; round < 8; round += 1) {
    assign();
    const sum = new Float64Array(count);
    const n = new Float64Array(count);
    for (let v = lo; v <= hi; v += 1) {
      // Even weight for the rare tones between paper and ink, which draw the edges.
      const w = Math.sqrt(histogram[v]);
      sum[nearest[v]] += w * v;
      n[nearest[v]] += w;
    }
    levels = levels.map((v, k) => {
      if (k === 0) return lo;
      if (k === count - 1) return hi;
      const target = n[k] ? sum[k] / n[k] : v;
      return Math.min(lo + (k + 0.35) * step, Math.max(lo + (k - 0.35) * step, target));
    });
  }
  assign();
  const map = Uint8Array.from(nearest, (k) => Math.round(levels[k]));
  const out = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < out.length; i += 1) out[i] = map[samples[i]];
  return out;
}

/** JPEG of high quality, with full colour resolution. Resolves with the file and its decoded samples. */
export async function encodeJpeg(samples, { width, height, channels }, quality) {
  const data = await sharp(samples, { raw: { width, height, channels }, limitInputPixels: false })
    .toColourspace(channels === 1 ? 'b-w' : 'srgb')
    .jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toBuffer();
  const back = await sharp(data, { limitInputPixels: false }).toColourspace(channels === 1 ? 'b-w' : 'srgb').raw().toBuffer({ resolveWithObject: true });
  if (back.info.channels !== channels) throw new Error('Unexpected JPEG channels');
  return { encoded: { data, filter: 'jpeg', bits: 8, space: channels === 1 ? 'gray' : 'rgb', method: `JPEG, quality ${quality}` }, samples: back.data };
}
