import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } from 'pdf-lib';
import { isImage } from './images.js';

/** Changes to the structure of a PDF that cannot be seen: nothing that is drawn is touched. */
const N = PDFName.of;
const dictOf = (o) => (o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null);

/** Visit every value of an object (not following references): `visit(value, set)`. */
function eachValue(object, visit) {
  if (object instanceof PDFArray) {
    for (let i = 0; i < object.size(); i += 1) {
      visit(object.get(i), (v) => object.set(i, v));
      eachValue(object.get(i), visit);
    }
    return;
  }
  const dict = dictOf(object);
  if (!dict) return;
  for (const [key, value] of dict.entries()) {
    visit(value, (v) => dict.set(key, v));
    eachValue(value, visit);
  }
}

/** Images drawn on each page, also inside forms: { pages: [[ref, …], …], masks: Set of refs used as masks }. */
export function pageImages(doc) {
  const { context } = doc;
  const masks = new Set();
  const pages = doc.getPages().map((page) => {
    const found = new Set();
    const seen = new Set();
    const walk = (resources) => {
      const xobjects = dictOf(context.lookup(dictOf(resources)?.get(N('XObject'))));
      for (const [, ref] of xobjects?.entries() ?? []) {
        const object = context.lookup(ref);
        if (!(ref instanceof PDFRef) || seen.has(ref) || !(object instanceof PDFStream)) continue;
        seen.add(ref);
        if (isImage(object)) {
          found.add(ref);
          for (const key of ['SMask', 'Mask']) {
            const mask = object.dict.get(N(key));
            if (!(mask instanceof PDFRef) || !isImage(context.lookup(mask))) continue;
            found.add(mask);
            masks.add(mask);
          }
        } else walk(context.lookup(object.dict.get(N('Resources'))));
      }
    };
    try {
      walk(page.node.Resources());
    } catch {
      // A damaged resource table: its images stay as they are.
    }
    return [...found];
  });
  return { pages, masks };
}

/** Let identical images share one copy; the same for fonts, colour profiles and other data. Returns how many images were dropped. */
export function shareImages(doc) {
  let images = 0;
  // Images may only turn out to be identical once they use the same colour profile.
  for (let more = true; more;) {
    const dropped = shareOnce(doc);
    images += dropped.images;
    more = dropped.all > 0;
  }
  return images;
}

function shareOnce(doc) {
  const { context } = doc;
  const first = new Map();
  const same = new Map();
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    const key = createHash('sha256').update(object.dict.toString()).update(object.contents).digest('hex');
    if (first.has(key)) same.set(ref, first.get(key));
    else first.set(key, ref);
  }
  const images = [...same.keys()].filter((ref) => isImage(context.lookup(ref))).length;
  if (same.size) {
    for (const [, object] of context.enumerateIndirectObjects()) eachValue(object, (v, set) => { if (same.has(v)) set(same.get(v)); });
    for (const ref of same.keys()) context.delete(ref);
  }
  return { images, all: same.size };
}

/** Page contents, fonts and profiles: the same bytes after unpacking, packed as well as Flate can. */
export function packStreams(doc) {
  const { context } = doc;
  let saved = 0;
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || isImage(object) || object.contents.length < 200) continue;
    const { dict } = object;
    const filter = dict.lookup(N('Filter'));
    // The document information (XMP) stays readable for programs that search for it in the file.
    if (dict.get(N('Type')) === N('Metadata') || dict.has(N('DecodeParms')) || dict.has(N('F')) || (filter && filter !== N('FlateDecode'))) continue;
    try {
      const plain = filter ? zlib.inflateSync(object.contents) : object.contents;
      const data = zlib.deflateSync(plain, { level: 9, memLevel: 9 });
      if (data.length >= object.contents.length || !zlib.inflateSync(data).equals(plain)) continue;
      const packed = dict.clone(context);
      packed.set(N('Filter'), N('FlateDecode'));
      packed.set(N('Length'), PDFNumber.of(data.length));
      context.assign(ref, PDFRawStream.of(packed, new Uint8Array(data)));
      saved += object.contents.length - data.length;
    } catch {
      // Damaged data stays as it is.
    }
  }
  return saved;
}

/** Remove page thumbnails, private data of other programs, and everything that nothing refers to. */
export function dropRedundant(doc) {
  const { context } = doc;
  for (const page of doc.getPages()) for (const key of ['Thumb', 'PieceInfo']) page.node.delete(N(key));
  const reached = new Set();
  const todo = Object.values(context.trailerInfo).filter(Boolean);
  while (todo.length) {
    const object = todo.pop();
    if (object instanceof PDFRef) {
      if (reached.has(object)) continue;
      reached.add(object);
      const target = context.lookup(object);
      if (target) todo.push(target);
    } else eachValue(object, (v) => { if (v instanceof PDFRef && !reached.has(v)) todo.push(v); });
  }
  let count = 0;
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (reached.has(ref)) continue;
    context.delete(ref);
    count += 1;
  }
  return count;
}
