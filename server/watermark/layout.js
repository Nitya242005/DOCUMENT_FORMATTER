import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import fontkit from '@pdf-lib/fontkit';

/**
 * Phase 6: where the watermark goes. Everything here is plain geometry, shared by
 * the page analysis (freeSpace.js), the PDF writer (apply.js) and the preview.
 *
 * Every page has the same list of possible places, described relative to its size.
 * A place is therefore just a number that means the same on every page, which is
 * what keeps the watermark in one position throughout a document.
 */
export const WATERMARK_TEXT = 'Classical Tamil Digital Library @CICT Chennai';

const require = createRequire(import.meta.url);
/** Liberation Sans (shipped with pdf.js; its licence allows embedding in documents). */
export const FONT_PATH = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts', 'LiberationSans-Regular.ttf');

const font = fontkit.create(fs.readFileSync(FONT_PATH));
/** Width and height of the text at font size 1, and how far letters such as g, y and @ go below the baseline. */
export const TEXT_WIDTH = [...WATERMARK_TEXT].reduce((sum, ch) => sum + font.glyphForCodePoint(ch.codePointAt(0)).advanceWidth, 0) / font.unitsPerEm;
export const TEXT_HEIGHT = 0.74;
export const TEXT_DEPTH = Math.max(0, ...[...WATERMARK_TEXT].map((ch) => -font.glyphForCodePoint(ch.codePointAt(0)).bbox.minY / font.unitsPerEm));

/** Neutral grey, partly transparent. The variants keep it legible on dark paper and plain dark areas. */
export const OPACITY = 0.6;
export const TONES = Object.freeze({
  1: { name: 'light paper', grey: 0.42 },
  2: { name: 'dark paper', grey: 0.12 },
  3: { name: 'very dark background', grey: 0.92 },
});

/** Clear space kept around the text, as a share of the font size. */
export const CLEARANCE = 0.45;
/** The watermark never goes higher than this share of the page height. */
export const ZONE = 0.2;

const SIZES = [1, 0.88, 0.76, 0.65];
const STEPS = Array.from({ length: 41 }, (_, i) => i - 2); // up from the usual place, in half font sizes
const SHIFTS = [0, -0.08, 0.08, -0.16, 0.16, -0.24, 0.24, -1, 1]; // share of the page width; ±1: at the side margin

/** Usual font size and distance from the bottom edge for a page (points). A4: about 10 pt and 6.4 mm. */
export function usual(pageWidth, pageHeight) {
  const size = Math.min(0.0142 * Math.sqrt(pageWidth * pageHeight), (0.6 * pageWidth) / TEXT_WIDTH, 0.1 * pageHeight);
  return { size, margin: Math.min(1.8 * size, 0.07 * pageHeight) };
}

/** The same list for every page. `cost`: how far a place is from the ideal one. */
export const PLACES = [];
for (const factor of SIZES) {
  for (const step of STEPS) {
    for (const shift of SHIFTS) {
      const cost = (step >= 0 ? 0.45 * step + 0.4 * Math.max(0, step - 7) : -0.8 * step)
        + 14 * (1 - factor)
        + (shift ? 4 + 8 * Math.min(0.32, Math.abs(shift)) : 0);
      PLACES.push({ factor, step, shift, cost });
    }
  }
}
export const USUAL_PLACE = PLACES.findIndex((p) => p.factor === 1 && p.step === 0 && p.shift === 0);

/** Box of one place on a page: { x, y (baseline, from the bottom), width, height, size }, or null if it does not fit. */
export function placeBox(index, pageWidth, pageHeight) {
  const p = PLACES[index];
  const u = usual(pageWidth, pageHeight);
  const size = u.size * p.factor;
  const width = TEXT_WIDTH * size;
  const height = TEXT_HEIGHT * size;
  const y = u.margin + p.step * 0.5 * u.size;
  const side = 0.06 * pageWidth;
  const centre = (pageWidth - width) / 2;
  const x = Math.abs(p.shift) === 1 ? (p.shift < 0 ? side : pageWidth - side - width) : centre + p.shift * pageWidth;
  if (y < 0.4 * size || y + height > ZONE * pageHeight || x < 0.6 * side || x + width > pageWidth - 0.6 * side) return null;
  return { x, y, width, height, size };
}

/** Added to the tone (1-3) of a free place when something stands below it: the watermark should come last on the page. */
export const ABOVE = 4;
/** Added when tiny paper specks, but no print, lie at a free place. */
export const SPECKS = 8;
const TONE_COST = [0, 0, 2, 6];
const toneAt = (space, k) => parseInt(space.free[k], 16) % ABOVE;
function costOf(space, k) {
  const v = parseInt(space.free[k] ?? '0', 16);
  return v ? PLACES[k].cost + TONE_COST[v % ABOVE] + (v & ABOVE ? 2 : 0) + (v & SPECKS ? 3 : 0) : Infinity;
}
const NO_PLACE = 12; // cost of a page that would need a place of its own

function describe(place, width, height) {
  const p = PLACES[place];
  const mm = Math.max(1, Math.round(Math.abs(p.step) * 0.5 * usual(width, height).size * (25.4 / 72)));
  const parts = [
    p.step ? `${mm} mm ${p.step > 0 ? 'higher' : 'lower'}` : null,
    p.shift ? `further to the ${p.shift < 0 ? 'left' : 'right'}` : null,
    p.factor < 1 ? `${Math.round(100 * (1 - p.factor))}% smaller` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'centred at the bottom';
}

/**
 * Choose a place on every page. `pages`: [{ width, height, space, already?, anyway? }], in
 * order, where `space` comes from freeSpace.js, or is null when the page could not be
 * read. First the place that suits the document as a whole is found; a page gets
 * another one only when something is printed there.
 */
export function choosePlaces(pages) {
  const known = pages.filter((p) => p.space && !p.already && !p.anyway);
  let common = USUAL_PLACE;
  if (known.length > 1) {
    let best = Infinity;
    for (let k = 0; k < PLACES.length; k += 1) {
      if (PLACES[k].cost > NO_PLACE) continue;
      let sum = 0;
      for (const p of known) sum += Math.min(NO_PLACE, costOf(p.space, k));
      if (sum < best - 1e-9) {
        best = sum;
        common = k;
      }
    }
  }
  return pages.map((p) => {
    const { width, height } = p;
    if (p.already) return { status: 'already', place: null, box: null, tone: null, note: 'This page already carries the watermark from an earlier run. It is not added twice.' };
    const result = (status, place, tone, note) => ({ status, place, box: placeBox(place, width, height), tone, note });
    if (!p.space) return result('unchecked', placeBox(common, width, height) ? common : USUAL_PLACE, 1, 'This page could not be read here, so it was not checked whether the place is free.');
    if (p.anyway) return result('anyway', p.space.least, p.space.leastTone, 'Placed over the page at your request, where it covers the least.');
    if (Number.isFinite(costOf(p.space, common))) {
      return result(common === USUAL_PLACE ? 'usual' : 'common', common, toneAt(p.space, common), common === USUAL_PLACE
        ? 'Usual place: centred at the bottom.'
        : `The place used throughout this document: ${describe(common, width, height)}.`);
    }
    let place = -1;
    let best = Infinity;
    for (let k = 0; k < PLACES.length; k += 1) {
      const cost = costOf(p.space, k) + 0.15 * Math.abs(PLACES[k].step - PLACES[common].step);
      if (cost < best) {
        best = cost;
        place = k;
      }
    }
    if (place < 0) return { status: 'none', place: null, box: null, tone: null, note: 'Not added: the bottom of this page is full, and the watermark would cover something.' };
    return result('moved', place, toneAt(p.space, place), `Moved, because something stands at the usual place: ${describe(place, width, height)}.`);
  });
}
