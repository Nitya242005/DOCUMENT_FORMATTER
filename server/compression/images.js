import zlib from 'node:zlib';
import sharp from 'sharp';
import { PDFArray, PDFHexString, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { undoPng } from './rows.js';
import { decodeG4 } from './verify.js';

const N = PDFName.of;
const nameOf = (v) => (v instanceof PDFName ? v.toString().slice(1) : null);
const numberOf = (v) => (v instanceof PDFNumber ? v.asNumber() : undefined);

export const isImage = (o) => o instanceof PDFRawStream && nameOf(o.dict.lookup(N('Subtype'))) === 'Image';

/**
 * How an image is stored: { width, height, bits, channels, space, names, filter, predictor, exact, lossy }.
 *   space   'gray' | 'rgb' (plain device colours) | 'keep' (anything else: the colour space stays)
 *   exact   its samples and colour space must stay; only the bytes may be packed better
 *   lossy   may be stored with quality-checked compression if the size limit requires it
 *   recode  a JPEG whose bytes may be packed better without touching its values
 *   filter  null when this program does not rewrite it (JBIG2 and JPEG 2000 are compact already)
 */
export function describeImage(stream) {
  const { dict } = stream;
  const { context } = dict;
  const filters = dict.lookup(N('Filter'));
  const names = filters instanceof PDFArray ? filters.asArray().map((f) => nameOf(context.lookup(f))) : filters ? [nameOf(filters)] : [];
  const parms = dict.lookup(N('DecodeParms'));
  const parm = parms instanceof PDFArray ? context.lookup(parms.get(0)) : parms;
  const get = (key) => numberOf(parm?.lookup?.(N(key)));
  const stencil = dict.lookup(N('ImageMask'))?.toString() === 'true';
  const colour = dict.lookup(N('ColorSpace'));
  const family = colour instanceof PDFArray ? nameOf(context.lookup(colour.get(0))) : nameOf(colour);
  let channels = { DeviceGray: 1, CalGray: 1, Indexed: 1, DeviceRGB: 3, CalRGB: 3 }[family] ?? null;
  if (family === 'ICCBased') channels = numberOf(context.lookup(colour.get(1))?.dict?.lookup(N('N'))) ?? null;
  if (stencil) channels = 1;
  const d = {
    width: numberOf(dict.lookup(N('Width'))),
    height: numberOf(dict.lookup(N('Height'))),
    bits: stencil ? 1 : numberOf(dict.lookup(N('BitsPerComponent'))) ?? 8,
    channels,
    space: family === 'DeviceGray' ? 'gray' : family === 'DeviceRGB' ? 'rgb' : 'keep',
    names,
    filter: null,
    predictor: get('Predictor') ?? 1,
  };
  // The meaning of the values depends on something else: never change a value.
  const special = dict.has(N('Decode')) || dict.has(N('Mask')) || family === 'Indexed';
  d.recode = names.length === 1 && names[0] === 'DCTDecode'; // its bytes can be packed better, whatever its colours mean
  d.exact = special || d.space === 'keep';
  d.lossy = !special && !stencil && d.bits === 8 && !dict.has(N('SMask'));
  const usual = d.width > 0 && d.height > 0 && (channels === 1 || channels === 3) && (d.bits === 8 || (d.bits === 1 && channels === 1));
  if (!usual || names.length > 1) return d;
  // Fax data of the usual kind can be stored better; other kinds stay.
  const flag = (key) => parm?.lookup?.(N(key))?.toString() === 'true';
  if (names[0] === 'CCITTFaxDecode' && d.bits === 1 && (get('K') ?? 0) < 0 && get('Columns') === d.width && !flag('EncodedByteAlign') && !flag('EndOfLine')) {
    d.filter = 'g4';
    d.inverted = flag('BlackIs1');
  }
  if (names[0] === 'DCTDecode' && d.bits === 8 && !special && !parm) d.filter = 'jpeg';
  else if (!names.length) d.filter = 'none';
  else if (names[0] === 'FlateDecode') {
    const png = d.predictor >= 10 && (get('Colors') ?? 1) === channels && get('Columns') === d.width && (get('BitsPerComponent') ?? 8) === d.bits;
    if (d.predictor === 1 || png) d.filter = 'flate';
  }
  return d;
}

/** Notes and colour profiles inside a JPEG file, which PDF readers ignore; they must not change the values here. */
export function withoutProfiles(jpeg) {
  const parts = [];
  let i = 2;
  let from = 0;
  while (i + 4 <= jpeg.length && jpeg[i] === 0xff && jpeg[i + 1] !== 0xda) {
    const end = i + 2 + jpeg.readUInt16BE(i + 2);
    const marker = jpeg[i + 1];
    if ((marker >= 0xe1 && marker <= 0xed) || marker === 0xef || marker === 0xfe) {
      parts.push(jpeg.subarray(from, i));
      from = end;
    }
    i = end;
  }
  parts.push(jpeg.subarray(from));
  return Buffer.concat(parts);
}

/** The samples of a described image: 8 bits each, or packed rows when `bits` is 1. */
export async function readSamples(bytes, d) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (d.filter === 'jpeg') {
    const { data: out, info } = await sharp(withoutProfiles(data), { limitInputPixels: false })
      .toColourspace(d.channels === 1 ? 'b-w' : 'srgb').raw().toBuffer({ resolveWithObject: true });
    if (info.width !== d.width || info.height !== d.height || info.channels !== d.channels) throw new Error('The JPEG does not match its description');
    return out;
  }
  if (d.filter === 'g4') {
    const rows = await decodeG4(data, d.width, d.height);
    if (d.inverted) for (let i = 0; i < rows.length; i += 1) rows[i] ^= 255;
    return rows;
  }
  const stride = Math.ceil((d.width * d.channels * d.bits) / 8);
  let raw = d.filter === 'flate' ? zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }) : data;
  if (d.filter === 'flate' && d.predictor >= 10) {
    if (raw.length < (stride + 1) * d.height) throw new Error('The image data is incomplete');
    raw = undoPng(raw, stride, d.height, Math.max(1, (d.channels * d.bits) >> 3));
  }
  if (raw.length < stride * d.height) throw new Error('The image data is incomplete');
  return raw.subarray(0, stride * d.height);
}

/** Put an encoded image (see encode.js) in the place of a stored one. */
export function replaceImage(context, ref, old, encoded) {
  const dict = old.dict.clone(context);
  for (const key of ['Filter', ...(encoded.sameData ? [] : ['DecodeParms']), 'Metadata', 'Length']) dict.delete(N(key));
  const [width, height] = ['Width', 'Height'].map((key) => numberOf(old.dict.lookup(N(key))));
  dict.set(N('Filter'), N({ flate: 'FlateDecode', jbig2: 'JBIG2Decode', g4: 'CCITTFaxDecode', jpeg: 'DCTDecode' }[encoded.filter]));
  if (!dict.has(N('ImageMask'))) dict.set(N('BitsPerComponent'), PDFNumber.of(encoded.bits));
  if (encoded.filter === 'g4') dict.set(N('DecodeParms'), context.obj({ K: -1, Columns: width, Rows: height }));
  else if (encoded.predictor) dict.set(N('DecodeParms'), context.obj({ Predictor: 15, Colors: encoded.predictor.colors, Columns: encoded.predictor.columns, BitsPerComponent: 8 }));
  if (encoded.space === 'gray') dict.set(N('ColorSpace'), N('DeviceGray'));
  else if (encoded.space === 'rgb') dict.set(N('ColorSpace'), N('DeviceRGB'));
  else if (encoded.space === 'palette') {
    const table = context.obj([N('Indexed'), N(encoded.palette.base === 'rgb' ? 'DeviceRGB' : 'DeviceGray'), encoded.palette.values.length / (encoded.palette.base === 'rgb' ? 3 : 1) - 1]);
    table.push(PDFHexString.of(Buffer.from(encoded.palette.values).toString('hex').toUpperCase()));
    dict.set(N('ColorSpace'), table);
  }
  const { data } = encoded;
  dict.set(N('Length'), PDFNumber.of(data.length));
  context.assign(ref, PDFRawStream.of(dict, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
}
