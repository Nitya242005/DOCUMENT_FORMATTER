import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { config } from '../../config.js';
import { getEnhancerPool } from '../../services/enhancer.js';
import { describeImage, replaceImage } from '../../compression/images.js';
import { PDFName, PDFNumber } from 'pdf-lib';
const numberOf = (v) => (v instanceof PDFNumber ? v.asNumber() : null);
import { dropRedundant, packStreams, pageImages, shareImages } from '../../compression/document.js';

/**
 * Quality-checked steps, the gentlest first. They are used only when the PDF is still too
 * large after everything that costs no quality at all.
 */
export const LEVELS = Object.freeze([
  { id: 'fine', label: '64 grey tones, or JPEG at quality 95', tones: 64, quality: 95 },
  { id: 'medium', label: '32 grey tones, or JPEG at quality 92', tones: 32, quality: 92 },
  { id: 'strong', label: '16 grey tones, or JPEG at quality 88', tones: 16, quality: 88 },
]);
const NAMES = { DCTDecode: 'JPEG', CCITTFaxDecode: 'CCITT fax', JBIG2Decode: 'JBIG2', JPXDecode: 'JPEG 2000', FlateDecode: 'Flate' };
const ROOM = 60_000; // bytes kept free below the limit for differences in the file structure
const SAMPLE = 8; // images used to estimate a step

const sizeOf = async (file) => (await fs.stat(file)).size;
// The bytes of one image, apart from the file: a view (even Buffer#slice) would send the whole file to the worker.
const ownCopy = (bytes) => Uint8Array.prototype.slice.call(bytes);
const sum = (list, value) => list.reduce((total, item) => total + value(item), 0);
const LOSSY_FILTERS = ['DCTDecode', 'JPXDecode'];
const mostly = (values) => [...new Set(values)].join(' + ');

/** Run `work` for every item, as many at once as there are threads. Once `more()` is false, no further ones start. */
async function inParallel(ctx, items, work, more = () => true) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(getEnhancerPool().size, items.length) }, async () => {
    while (next < items.length && more()) {
      ctx.throwIfCancelled();
      const item = items[next];
      next += 1;
      await work(item);
    }
  }));
}

/** All images of the document with the way they are stored now. */
function listImages(doc) {
  const { context } = doc;
  const { pages, masks } = pageImages(doc);
  const users = new Map();
  pages.forEach((refs, page) => refs.forEach((ref) => users.set(ref, [...(users.get(ref) ?? []), page])));
  return [...users].map(([ref, onPages]) => {
    const stream = context.lookup(ref);
    const image = describeImage(stream);
    const stored = image.names.map((n) => NAMES[n] ?? n).join(' + ') || 'Uncompressed';
    const item = {
      ref, stream, image, stored, pages: onPages, size: stream.contents.length, refused: null, used: null, lossy: Boolean(image.filter) && image.lossy && !masks.has(ref), mask: masks.has(ref),
      original: { size: stream.contents.length, method: `${stored}, unchanged`, lossless: true, bits: image.bits, channels: image.space === 'gray' ? 1 : image.channels },
    };
    item.now = item.original;
    return item;
  });
}


/** The three kinds of result. C is never called lossless, and A is always kept. */
export const VERSIONS = Object.freeze({
  original: { id: 'original', letter: 'A', label: 'Original quality' },
  lossless: { id: 'lossless', letter: 'B', label: 'Lossless optimized' },
  checked: { id: 'checked', letter: 'C', label: 'Quality-controlled compressed' },
});

/** Why the lossless version is as large as it is, and whether more can be expected. */
function analyse(images, pages, { before, lossless, target }) {
  const stored = sum(images, (i) => i.original.size);
  const already = sum(images.filter((i) => i.image.names.some((n) => LOSSY_FILTERS.includes(n))), (i) => i.original.size);
  const gap = Math.max(0, lossless - target + 1);
  return {
    gap,
    imageShare: before ? Math.min(1, stored / before) : 0,
    lossyShare: stored ? already / stored : 0, // part of the image data that was compressed with loss before it came here
    needed: gap / lossless,
    // Every image went through every suitable lossless method, so only a tiny rest could still be found.
    realistic: gap > 0 && gap / lossless < 0.005,
    largest: [...pages].sort((a, b) => b.after - a.after).slice(0, 10).map((p) => ({ page: p.page, size: p.after, share: p.share })),
  };
}

const isChanged = (item) => item.now !== item.original;

/** What the user sees about each page: its images, how they were stored, and what became of them. */
function describePages(doc, images) {
  const all = sum(images, (i) => i.now.size);
  return doc.getPages().map((page, index) => {
    const own = images.filter((i) => i.pages.includes(index));
    const main = own.reduce((a, b) => (!a || b.image.width * b.image.height > a.image.width * a.image.height ? b : a), null);
    const { width, height } = page.getSize();
    const share = (key) => Math.round(sum(own, (i) => i[key].size / i.pages.length));
    return {
      page: index + 1,
      before: share('original'),
      after: share('now'),
      share: all ? share('now') / all : 0, // of all image data
      bitsPerPixel: main ? Math.round((800 * main.now.size) / (main.image.width * main.image.height)) / 100 : null,
      depth: main ? { before: main.original.bits * (main.original.channels ?? 1), after: main.now.bits * (main.now.channels ?? 1) } : null,
      used: main?.used ?? null,
      width: main?.image.width ?? null,
      height: main?.image.height ?? null,
      dpi: main ? Math.round((Math.max(main.image.width, main.image.height) / Math.max(width, height)) * 72) : null,
      colour: !main ? 'Text and drawings' : main.now.bits === 1 ? 'Black and white' : main.now.channels === 1 ? 'Grey' : 'Colour',
      stored: mostly(own.map((i) => i.stored)) || null,
      method: mostly(own.map((i) => i.now.method)) || 'Unchanged',
      lossless: own.every((i) => i.now.lossless),
      check: own.map((i) => i.now.check).find(Boolean) ?? null,
      refused: own.map((i) => i.refused).find(Boolean) ?? null,
    };
  });
}

/** Read a written file back and compare the pages of the changed images with the PDF before compression. */
async function verify(ctx, doc, source, file, items) {
  const pages = [...new Set(items.filter(isChanged).flatMap((i) => i.pages))].sort((a, b) => a - b);
  const pool = getEnhancerPool();
  const share = Math.min(40, Math.max(1, Math.ceil(pages.length / pool.size)));
  // Never enlarge a coarse image: its pixels are compared, not the way a reader enlarges them.
  const dpis = new Map(pages.map((p) => {
    const { width, height } = doc.getPage(p).getSize();
    return [p, Math.max(...items.filter((i) => i.pages.includes(p)).map((i) => (72 * Math.max(i.image.width, i.image.height)) / Math.max(width, height)))];
  }));
  const chunks = [];
  for (let i = 0; i < pages.length; i += share) chunks.push(pages.slice(i, i + share));
  const result = { pages: pages.length, wrong: [], unread: [], dot: 0, tone: 0, detail: 1, peak: 0 };
  await inParallel(ctx, chunks, async (chunk) => {
    const r = await pool.run({ kind: 'compare-pdfs', before: source, after: file, pages: chunk, dpis: chunk.map((p) => dpis.get(p)) });
    result.wrong.push(...r.wrong);
    result.unread.push(...r.unread.map((p) => p + 1));
    result.dot = Math.max(result.dot, r.worst.dot);
    result.tone = Math.max(result.tone, r.worst.tone);
    result.peak = Math.max(result.peak, r.worst.peak);
    result.detail = Math.min(result.detail, r.worst.detail);
  });
  return result;
}

async function compress(ctx, { source, before, target, written }) {
  const pool = getEnhancerPool();
  const doc = await PDFDocument.load(await fs.readFile(source), { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) {
    return { report: {
      status: before < target ? 'not-needed' : 'over',
      note: 'This PDF is permission-protected and cannot be compressed as a plain copy. Use "Adaptive enhancement" to create a new, smaller PDF from its pages.',
    } };
  }
  const { context } = doc;
  const attempts = [];
  const shared = shareImages(doc);
  packStreams(doc);
  const images = listImages(doc);
  const use = (item, encoded, extra) => {
    replaceImage(context, item.ref, item.stream, encoded);
    const channels = encoded.space === 'keep' ? item.original.channels : encoded.space === 'rgb' ? 3 : 1;
    item.now = { size: encoded.data.length, method: encoded.method, bits: encoded.bits, channels, ...extra };
  };

  /** Write the PDF and read it back. Images on pages that do not match are put back as they were. */
  const saveChecked = async (message) => {
    ctx.reportProgress(message.at, 100, message.text);
    const save = async () => {
      const file = path.join(ctx.workDir, `compressed-${randomUUID()}.pdf`);
      written.push(file);
      await fs.writeFile(file, await doc.save({ useObjectStreams: true, updateFieldAppearances: false }));
      return file;
    };
    let file = await save();
    let check = await verify(ctx, doc, source, file, images);
    if (check.wrong.length) {
      const wrong = new Set(check.wrong);
      for (const item of images) {
        if (!isChanged(item) || !item.pages.some((p) => wrong.has(p))) continue;
        context.assign(item.ref, item.stream);
        item.now = item.original;
        item.lossy = false;
      }
      file = await save();
      check = { ...(await verify(ctx, doc, source, file, images)), restored: [...wrong].map((p) => p + 1).sort((a, b) => a - b) };
      if (check.wrong.length) throw new Error(`page ${check.wrong[0] + 1} did not come back unchanged`);
    }
    delete check.wrong;
    return { path: file, size: await sizeOf(file), check };
  };

  // --- 1. Everything that costs no quality ---------------------------------------------
  // Each image goes to a worker as a copy of its own bytes: a view into the file would send the
  // whole file with every image.
  // Pages this application stored in the smallest lossless form already (FULL_LOSSLESS, see
  // assemblePdf) are not decoded and searched again.
  const searched = (i) => i.stream.dict.get(PDFName.of('CICTLossless'))?.toString() === '/Full';
  const readable = images.filter((i) => (i.image.filter || i.image.recode) && !searched(i));
  // Their checked losses are made from the enhanced page itself (it may be stored as a palette).
  for (const item of images) {
    const at = searched(item) ? numberOf(item.stream.dict.get(PDFName.of('CICTPage'))) : null;
    const png = Number.isInteger(at) ? ctx.enhancedPages?.[at]?.output?.path : null;
    if (png && !item.mask && item.image.bits === 8) Object.assign(item, { png, lossy: true });
  }
  let done = 0;
  await inParallel(ctx, readable, async (item) => {
    try {
      const { encoded, used } = await pool.run({ kind: 'lossless-image', bytes: ownCopy(item.stream.contents), image: item.image });
      item.used = used;
      if (encoded) use(item, encoded, { lossless: true });
    } catch {
      item.lossy = false; // cannot be read here: it stays exactly as it is
    }
    done += 1;
    ctx.reportProgress((40 * done) / readable.length, 100, `Compressing page images without loss: ${done} of ${readable.length}`);
  });
  const dropped = dropRedundant(doc);
  const estimated = before - sum(images, (i) => i.size - i.now.size);
  let lossless = await saveChecked({ at: 41, text: 'Saving the PDF and comparing its pages' });
  if (lossless.size >= before) lossless = { ...lossless, path: source, size: before, same: true }; // nothing gained: the file stays as it is
  attempts.push({ id: 'lossless', label: 'Lossless: the same pixels, stored better', size: lossless.size, changed: images.filter(isChanged).length, refused: 0, estimated: false });
  const facts = { shared, dropped, estimated, lossless: lossless.size, attempts };
  const losslessPages = describePages(doc, images);
  facts.analysis = analyse(images, losslessPages, { before, lossless: lossless.size, target });
  // The best quality is always kept: the PDF as it was, and the version with the same pixels.
  const full = [{ ...VERSIONS.original, path: source, size: before }];
  if (!lossless.same) full.push({ ...VERSIONS.lossless, path: lossless.path, size: lossless.size });
  if (lossless.size < target) {
    return { files: { path: lossless.path, versions: full }, report: { ...facts, status: 'lossless', final: lossless.size, met: true, pages: losslessPages, check: lossless.check } };
  }

  // --- 2. Small losses, each one checked, the largest images first -----------------------
  const lossy = images.filter((i) => i.lossy);
  const rest = lossless.size - sum(lossy, (i) => i.now.size);
  const total = () => rest + sum(lossy, (i) => i.now.size);
  const known = new Map(LEVELS.map((level) => [level, new Map()]));
  const attempt = async (item, level) => {
    const results = known.get(level);
    if (!results.has(item)) {
      results.set(item, await pool.run(item.png ? { kind: 'smaller-image', png: item.png, level } : { kind: 'smaller-image', bytes: ownCopy(item.stream.contents), image: item.image, level })
        .catch(() => ({ encoded: null, reasons: ['the image could not be read'] })));
    }
    return results.get(item);
  };

  // In a long document a few pages show which steps cannot be enough, so that no time is lost on them.
  const bySize = [...lossy].sort((a, b) => b.now.size - a.now.size);
  const sample = lossy.length > 3 * SAMPLE ? bySize.filter((_, i) => i % Math.floor(bySize.length / SAMPLE) === 0) : null; // evenly from large to small
  const guesses = new Map();
  if (sample) {
    ctx.reportProgress(48, 100, 'Finding out how much compression is needed');
    await inParallel(ctx, LEVELS.flatMap((level) => sample.map((item) => ({ item, level }))), ({ item, level }) => attempt(item, level));
    const now = sum(sample, (i) => i.now.size);
    for (const level of LEVELS) {
      const then = sum(sample, (i) => Math.min(i.now.size, known.get(level).get(i).encoded?.data.length ?? Infinity));
      guesses.set(level, Math.round(rest + ((total() - rest) * then) / now));
    }
  }

  // Out of reach with every step: then only the step that saves most is carried out, and only if
  // the smaller version is worth offering beside the one with full quality.
  const best = sample && LEVELS.reduce((a, b) => (guesses.get(b) < guesses.get(a) ? b : a));
  const hopeless = Boolean(sample) && guesses.get(best) > 1.25 * target;
  const skipped = (level) => {
    if (!sample) return false;
    // Several PDFs at once (lean): when even the strongest checked step is expected to stay above
    // the limit, it is not worth many minutes; the lossless version is delivered.
    if (ctx.lean && guesses.get(best) > target) return true;
    if (hopeless) return level !== best || guesses.get(level) > 0.8 * lossless.size;
    return level !== LEVELS.at(-1) && guesses.get(level) > 1.1 * target;
  };
  for (const level of LEVELS) {
    if (!lossy.length) break;
    if (skipped(level)) {
      attempts.push({ id: level.id, label: level.label, size: guesses.get(level), changed: 0, refused: 0, estimated: true });
      continue;
    }
    let tried = 0;
    let changed = 0;
    let refused = 0;
    const order = [...lossy].sort((a, b) => b.now.size - a.now.size);
    await inParallel(ctx, order, async (item) => {
      const r = await attempt(item, level);
      known.get(level).set(item, { encoded: null, reasons: r.reasons ?? [] }); // give the memory back
      tried += 1;
      if (!r.encoded) {
        refused += 1;
        if (item.now.lossless) item.refused = r.reasons.join(', ');
      } else if (r.encoded.data.length < 0.98 * item.now.size) {
        use(item, r.encoded, { lossless: false, check: r.check });
        item.refused = null;
        changed += 1;
      }
      ctx.reportProgress(50 + (38 * tried) / order.length, 100, `Compressing with a quality check: image ${tried} of up to ${order.length}`);
    }, () => total() >= target - ROOM);
    attempts.push({ id: level.id, label: level.label, size: total(), changed, refused, estimated: false });
    if (total() < target - ROOM) break;
  }
  const smaller = lossy.some((i) => !i.now.lossless) ? await saveChecked({ at: 90, text: 'Saving the PDF and comparing its pages' }) : null;
  if (smaller) attempts.findLast((a) => !a.estimated).size = smaller.size;

  // --- 3. The honest result ----------------------------------------------------------------
  const pages = describePages(doc, images);
  if (smaller && smaller.size < target) {
    return {
      files: { path: smaller.path, versions: [...full, { ...VERSIONS.checked, path: smaller.path, size: smaller.size }] },
      report: { ...facts, status: 'checked', final: smaller.size, met: true, pages, check: smaller.check },
    };
  }
  const useful = smaller && smaller.size < 0.97 * lossless.size;
  return {
    files: { path: lossless.path, versions: useful ? [...full, { ...VERSIONS.checked, path: smaller.path, size: smaller.size }] : full },
    report: {
      ...facts,
      status: 'over',
      final: lossless.size,
      met: false,
      pages: losslessPages.map((p, i) => ({ ...p, refused: pages[i].refused })),
      check: lossless.check,
      note: hopeless || (ctx.lean && sample && guesses.get(best) > target)
        ? 'Even the strongest compression that keeps the quality would not be enough, so the PDF is delivered with full quality.'
        : 'No version below the limit passed the quality check, so the PDF is delivered with full quality.',
    },
  };
}

/**
 * Phase 7: bring the finished PDF below 50 MB without giving up quality.
 *
 *  1. Lossless: every image is stored in the smallest form that returns exactly the same
 *     pixels: JPEG data packed better with the same coefficients, grey instead of colour, few
 *     tones, JBIG2 or CCITT Group 4, Flate with searched row filters. Identical images, fonts
 *     and profiles are shared, and objects that nothing uses are dropped.
 *  2. Only if the file is still too large: the images that take most room are stored with
 *     slightly fewer grey tones or as high-quality JPEG, one step at a time. Each result is
 *     compared with the image before compression, and refused if the difference could be seen.
 *  3. The written file is measured, read back and compared page by page.
 *
 * Pixel dimensions never change. If the limit cannot be reached this way, the lossless file is
 * delivered and the report says so. `ctx.document.versions` holds every version that differs:
 * A as it was before compression, B with the same pixels, C with checked losses.
 */
export const compressStage = {
  id: 'compress',
  label: 'Reducing the file size',
  isEnabled: () => true,
  async run(ctx) {
    const { targetBytes: target } = config.compression;
    const source = ctx.document.path;
    const before = await sizeOf(source);
    const started = Date.now();
    let memory = 0;
    const watch = setInterval(() => { memory = Math.max(memory, process.memoryUsage.rss()); }, 250);
    const base = {
      target, input: sum(ctx.inputs, (f) => f.size), before, estimated: before, lossless: before, final: before, met: before < target,
      pageCount: ctx.document.pages, shared: 0, dropped: 0, attempts: [], pages: [], check: null, note: null, analysis: null,
    };
    // A PDF that is already below the limit is delivered as it is, whatever was uploaded.
    if (before < target) {
      clearInterval(watch);
      ctx.document.compression = { ...base, status: 'not-needed', note: 'The PDF is already below the limit, so it was not compressed.' };
      return;
    }
    const written = [];
    try {
      let result;
      try {
        result = await compress(ctx, { source, before, target, written });
      } catch (err) {
        if (err.name === 'CancelledError') throw err;
        // Compression must never cost the user the finished PDF.
        console.error('Compression was given up:', err);
        result = { report: { status: before < target ? 'not-needed' : 'over', note: `The PDF could not be compressed (${err.message}), so it is delivered as it was.` } };
      }
      const measured = { seconds: Math.round((Date.now() - started) / 100) / 10, peakMemory: Math.max(memory, process.memoryUsage.rss()) };
      ctx.document = { ...ctx.document, ...result.files, compression: { ...base, ...result.report, ...measured } };
    } finally {
      clearInterval(watch);
      const kept = [ctx.document.path, ...(ctx.document.versions ?? []).map((v) => v.path)];
      await Promise.all([source, ...written].filter((file) => !kept.includes(file)).map((file) => fs.rm(file, { force: true })));
    }
  },
};
