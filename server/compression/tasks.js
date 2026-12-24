import zlib from 'node:zlib';
import sharp from 'sharp';
import { closeCachedDocument, openDocument, renderPdfPage } from '../imaging/pdfRenderer.js';
import { encodeBits, encodeJpeg, encodeLossless, greyOf, recodeJpeg, reduceTones, roughFlateSize } from './encode.js';
import { readSamples } from './images.js';
import { compareImages } from './quality.js';
import { returnsSame } from './verify.js';

/** Worker tasks of Phase 7. */

const plain = (e) => ({ ...e, data: new Uint8Array(e.data) }); // a copy of its own, not part of a shared buffer

/** What an image really uses, whatever it is stored as: { colour, tones } (tones only without colour). */
function usedColours(samples, { bits, channels }) {
  if (bits === 1) return { colour: 'Black and white', tones: 2 };
  if (channels === 3) {
    let most = 0;
    let coloured = 0;
    for (let i = 0; i < samples.length; i += 3) {
      const [r, g, b] = [samples[i], samples[i + 1], samples[i + 2]];
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      if (spread > most) most = spread;
      if (spread > 24) coloured += 1;
    }
    if (most) return { colour: coloured > samples.length / 3000 ? 'Colour' : 'Nearly grey', tones: null };
  }
  const seen = new Uint8Array(256);
  for (let i = 0; i < samples.length; i += channels) seen[samples[i]] = 1;
  const tones = seen.reduce((a, b) => a + b, 0);
  return { colour: tones <= 2 && seen[0] + seen[255] === tones ? 'Black and white' : 'Grey', tones };
}

/**
 * Store one image without loss, in the smallest of all suitable forms. Each candidate is
 * decoded again and must return every pixel. Resolves with { encoded, used }: `encoded` is
 * null when nothing is gained.
 */
export async function losslessImage({ bytes, image }) {
  const { width, height, channels } = image;
  const shape = { width, height, channels, bits: image.bits };
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let best = { data }; // as it is
  if (image.recode) {
    const recoded = await recodeJpeg(data).catch(() => null);
    if (recoded && recoded.length < best.data.length) best = { data: recoded, filter: 'jpeg', bits: image.bits, space: 'keep', sameData: true, method: 'JPEG, same image data packed better' };
  }
  let used = null;
  if (image.filter) {
    const samples = await readSamples(bytes, image);
    used = usedColours(samples, image);
    let made;
    if (image.bits === 1) made = encodeBits(samples, width, height, 'keep');
    else {
      const lossless = (quick) => encodeLossless(samples, shape, { exact: image.exact, quick });
      // Plain pixels are seldom smaller than a JPEG: a quick look tells whether to search. On scanned
      // book pages they are 2 to 3 times larger, and a rough size from three bands shows that at once
      // (measured on 362 pages: rough 1.6 to 3.5 times the JPEG, the full look never below 2.8).
      if (image.filter !== 'jpeg' || (roughFlateSize(samples, shape) < 1.3 * best.data.length && (await lossless(true)).data.length < 1.2 * best.data.length)) made = await lossless(false);
    }
    // A JPEG with the same data suits every reader, so plain pixels must be clearly smaller to replace it.
    const enough = image.filter === 'jpeg' ? 0.97 : 1;
    if (made && made.data.length < enough * best.data.length && (await returnsSame(made, samples, shape))) best = made;
  }
  return { encoded: best.filter && best.data.length < 0.995 * data.length ? plain(best) : null, used };
}

/**
 * One enhanced page (a lossless PNG) in the smallest lossless form, for the finished PDF: black
 * and white as JBIG2 or CCITT G4, few tones as a palette, grey or colour as Flate with the best
 * row filter. `full`: also the long search (used when the PDF is likely to stay above 50 MB).
 * The result is decoded again and must return every pixel; otherwise plain Flate is used.
 * Resolves with { encoded, width, height }.
 */
export async function encodePage({ path, full = false }) {
  const { data, info } = await sharp(path, { limitInputPixels: false }).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  if (info.channels !== 1 && info.channels !== 3) throw new Error(`Unexpected channel count ${info.channels}`);
  const grey = info.channels === 3 ? greyOf(data) : null;
  const samples = grey ?? data;
  const shape = { width, height, channels: grey ? 1 : info.channels };
  const simple = () => ({ data: zlib.deflateSync(samples, { level: 6 }), filter: 'flate', bits: 8, space: shape.channels === 1 ? 'gray' : 'rgb', method: 'Flate' });
  let encoded;
  try {
    encoded = await encodeLossless(samples, shape, { quick: !full });
    // A palette cannot be given checked losses later; it is used only with the full search, where
    // compression takes its losses from the page itself (see smallerImage).
    if (!full && encoded.space === 'palette') encoded = { ...(await encodeLossless(samples, shape, { exact: true, quick: true })), space: shape.channels === 1 ? 'gray' : 'rgb' };
    if (!(await returnsSame(encoded, samples, { ...shape, bits: 8 }))) encoded = simple();
  } catch {
    encoded = simple();
  }
  return { encoded: plain(encoded), width, height, full: Boolean(full) };
}

/**
 * Store one image with a little loss: fewer grey tones and high-quality JPEG are tried, and
 * the smaller one that passes the quality check is taken. Always made from the image as it
 * was before compression, never from an earlier attempt.
 */
export async function smallerImage({ bytes, image, level, png = null }) {
  let samples;
  let shape;
  if (png) {
    // A page this application stored itself: its pixels come from the enhanced page, exactly.
    const { data, info } = await sharp(png, { limitInputPixels: false }).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
    samples = data;
    shape = { width: info.width, height: info.height, channels: info.channels };
  } else {
    samples = await readSamples(bytes, image);
    shape = { width: image.width, height: image.height, channels: image.channels };
  }
  const keep = !png && image.space === 'keep';
  if (shape.channels === 3 && !keep) {
    const grey = greyOf(samples);
    if (grey) {
      samples = grey;
      shape = { ...shape, channels: 1 };
    }
  }
  const tried = [];
  const jpeg = await encodeJpeg(samples, shape, level.quality);
  if (shape.channels === 1) {
    const reduced = reduceTones(samples, level.tones);
    let encoded = await encodeLossless(reduced, shape, { exact: keep, quick: true });
    // The long search gains up to a tenth; it is left out where that could not change the choice.
    if (encoded.data.length < 1.15 * jpeg.encoded.data.length || !compareImages(samples, jpeg.samples, shape).pass) encoded = await encodeLossless(reduced, shape, { exact: keep });
    tried.push({ encoded: { ...encoded, method: `${level.tones} grey tones, Flate` }, check: compareImages(samples, reduced, shape) });
  }
  tried.push({ encoded: { ...jpeg.encoded, ...(keep ? { space: 'keep' } : {}) }, check: compareImages(samples, jpeg.samples, shape) });
  const passed = tried.filter((t) => t.check.pass).sort((a, b) => a.encoded.data.length - b.encoded.data.length)[0];
  if (passed) return { encoded: plain(passed.encoded), check: passed.check };
  return { encoded: null, reasons: [...new Set(tried.flatMap((t) => t.check.reasons))] };
}

/**
 * Read two PDFs back with a PDF reader and compare the given pages as displayed.
 * Resolves with the pages that differ more than the quality limits allow.
 */
export async function comparePdfs({ before, after, pages, dpi = 110, dpis = [] }) {
  const load = async (path) => {
    const doc = await openDocument(path);
    const out = [];
    for (const [i, page] of pages.entries()) out.push(await renderPdfPage(path, page, Math.min(dpi, dpis[i] ?? dpi), { maxPixels: 12_000_000 }).catch((err) => ({ failed: err.message })));
    return { count: doc.numPages, out };
  };
  try {
    const a = await load(before);
    const b = await load(after);
    if (a.count !== b.count) throw new Error('The number of pages has changed');
    const wrong = [];
    const unread = [];
    const worst = { dot: 0, tone: 0, detail: 1, peak: 0 };
    pages.forEach((page, i) => {
      const [p, q] = [a.out[i], b.out[i]];
      if (p.failed) {
        // Blank, or not readable here before either; its images were still compared one by one.
        unread.push(page);
        return;
      }
      if (q.failed || p.width !== q.width || p.height !== q.height || p.pageWidthPt !== q.pageWidthPt || p.pageHeightPt !== q.pageHeightPt) {
        wrong.push(page);
        return;
      }
      const c = compareImages(p.rgb, q.rgb, { width: p.width, height: p.height, channels: 3 });
      if (!c.pass) wrong.push(page);
      worst.dot = Math.max(worst.dot, c.dot);
      worst.tone = Math.max(worst.tone, c.tone);
      worst.peak = Math.max(worst.peak, c.peak);
      worst.detail = Math.min(worst.detail, c.detail);
    });
    return { wrong, worst, unread };
  } finally {
    await closeCachedDocument();
  }
}

/** Picture of one page of a finished PDF, `width` pixels wide, for the comparison in the review. */
export async function pdfPagePicture({ path, page, width, target }) {
  try {
    const doc = await openDocument(path);
    const view = (await doc.getPage(page + 1)).getViewport({ scale: 1 });
    const r = await renderPdfPage(path, page, (72 * width) / view.width);
    await sharp(Buffer.from(r.rgb.buffer, r.rgb.byteOffset, r.rgb.byteLength), { raw: { width: r.width, height: r.height, channels: 3 }, limitInputPixels: false })
      .png({ compressionLevel: 2 }).toFile(target);
    return { width: r.width, height: r.height };
  } finally {
    await closeCachedDocument();
  }
}
