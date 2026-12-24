import sharp from 'sharp';
import { labelComponents } from '../imaging/edges/morphology.js';
import { ABOVE, CLEARANCE, PLACES, SPECKS, TEXT_DEPTH, ZONE, placeBox, usual } from './layout.js';

/**
 * Phase 6: find out where the bottom of a page is free.
 *
 * Anything that stands out from its surroundings counts as content: print, faint
 * footnotes, page numbers, rules, pictures, the edge of the sheet. Plain paper is
 * free, whatever its tone. Nothing is recognised or guessed, so an unknown kind of
 * content is protected as well.
 */
const PX_PER_SIZE = 21; // analysis scale: pixels per font size (about 150 dpi on A4)
const SPECK_SIDE = 2; // pixels at that scale: about 0.3 mm on A4

/** Largest minus smallest value within `r` pixels. */
function localRange(img, w, h, r) {
  const pass = (src, pick) => {
    const mid = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let v = src[y * w + x];
        for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k += 1) v = pick(v, src[y * w + k]);
        mid[y * w + x] = v;
      }
    }
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let v = mid[y * w + x];
        for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k += 1) v = pick(v, mid[k * w + x]);
        out[y * w + x] = v;
      }
    }
    return out;
  };
  const hi = pass(img, (a, b) => (a > b ? a : b));
  const lo = pass(img, (a, b) => (a < b ? a : b));
  return hi.map((v, i) => v - lo[i]);
}

function integral(values, w, h) {
  const sum = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y += 1) {
    let row = 0;
    for (let x = 0; x < w; x += 1) {
      row += values[y * w + x];
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
  }
  return (x0, y0, x1, y1) => sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
}

/**
 * `raster`: { data, width, height, channels } of the page image; `sheet`: { pageWidth,
 * pageHeight, x, y, drawWidth, drawHeight }, where it lies on the page (points, from the
 * bottom left). Returns { free, least, leastTone }: one hexadecimal digit
 * per place (0: something is there; 1-3: free, with the tone to use, plus ABOVE and SPECKS), and the place that covers least.
 */
export async function findFreeSpace(raster, sheet) {
  const { pageWidth, pageHeight } = sheet;
  const scale = Math.max(PX_PER_SIZE / usual(pageWidth, pageHeight).size, 100 / 72);
  const w = Math.max(1, Math.round(pageWidth * scale));
  const h = Math.max(1, Math.round((ZONE + 0.03) * pageHeight * scale)); // only the bottom of the page
  const strip = new Uint8Array(w * h).fill(255);

  // The part of the image that lies in the strip.
  const topPt = Math.min(sheet.y + sheet.drawHeight, h / scale);
  const share = Math.max(0, (topPt - sheet.y) / sheet.drawHeight);
  const rows = Math.min(raster.height, Math.ceil(share * raster.height));
  if (rows > 0) {
    const iw = Math.max(1, Math.round(sheet.drawWidth * scale));
    const ih = Math.max(1, Math.round((rows / raster.height) * sheet.drawHeight * scale));
    const from = (raster.height - rows) * raster.width * raster.channels;
    const data = await sharp(raster.data.subarray(from), { raw: { width: raster.width, height: rows, channels: raster.channels }, limitInputPixels: false })
      .resize(iw, ih, { fit: 'fill', kernel: 'cubic' })
      .toColourspace('b-w')
      .raw()
      .toBuffer();
    const left = Math.round(sheet.x * scale);
    const bottom = h - Math.round(sheet.y * scale);
    for (let y = 0; y < ih; y += 1) {
      const ty = bottom - ih + y;
      if (ty < 0 || ty >= h) continue;
      for (let x = 0; x < iw; x += 1) if (left + x >= 0 && left + x < w) strip[ty * w + left + x] = data[y * iw + x];
    }
  }

  const range = localRange(strip, w, h, 2);
  // Paper grain must not count as content; a faint footnote must.
  const counts = new Uint32Array(256);
  for (const v of range) counts[v] += 1;
  let grain = 0;
  for (let sum = counts[0]; sum < range.length / 2; sum += counts[grain]) grain += 1;
  const limit = Math.max(18, Math.min(36, 2.5 * grain));
  const busy = integral(range.map((v) => (v > limit ? 1 : 0)), w, h);
  const level = integral(strip, w, h);

  // Scanned paper is often covered with specks far smaller than a pulli. They are told from print by
  // size: `print` holds every mark that is larger, `specks` the middle of each tiny one.
  const marks = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [x0, y0, x1, y1] = [Math.max(0, x - 10), Math.max(0, y - 10), Math.min(w, x + 11), Math.min(h, y + 11)];
      if (Math.abs(strip[y * w + x] - level(x0, y0, x1, y1) / ((x1 - x0) * (y1 - y0))) > limit) marks[y * w + x] = 1;
    }
  }
  const parts = labelComponents(marks, w, h);
  const isSpeck = (l) => Math.max(parts.x1[l] - parts.x0[l], parts.y1[l] - parts.y0[l]) + 1 <= SPECK_SIDE;
  const middles = new Uint8Array(w * h);
  for (let l = 1; l <= parts.count; l += 1) if (isSpeck(l)) middles[parts.y0[l] * w + parts.x0[l]] = 1;
  const print = integral(marks.map((v, i) => (v && !isSpeck(parts.labels[i]) ? 1 : 0)), w, h);
  const specks = integral(middles, w, h);
  /** Only specks here, scattered at random? A row of them may be a dotted line. */
  const onlySpecks = (x0, y0, x1, y1) => {
    if (print(x0, y0, x1, y1) > 0) return false;
    const average = (3 * specks(x0, y0, x1, y1)) / (y1 - y0); // specks in three rows
    for (let y = y0; y + 3 <= y1; y += 1) {
      const row = specks(x0, y, x1, y + 3);
      if (row >= 6 && row > 2.5 * average) return false;
    }
    return true;
  };

  let free = '';
  let least = -1;
  let leastTone = 1;
  let fewest = Infinity;
  for (let k = 0; k < PLACES.length; k += 1) {
    const b = placeBox(k, pageWidth, pageHeight);
    if (!b) {
      free += '0';
      continue;
    }
    const gap = CLEARANCE * b.size;
    const x0 = Math.max(0, Math.floor((b.x - gap) * scale));
    const x1 = Math.min(w, Math.ceil((b.x + b.width + gap) * scale));
    const y0 = Math.max(0, h - Math.ceil((b.y + b.height + gap) * scale));
    // The clear space below starts under the letters that go below the baseline (g, y, @).
    const y1 = Math.min(h, h - Math.floor(Math.max(0, b.y - TEXT_DEPTH * b.size - gap) * scale));
    const covered = busy(x0, y0, x1, y1);
    const area = (x1 - x0) * (y1 - y0);
    const mean = level(x0, y0, x1, y1) / area;
    const tone = mean >= 170 ? 1 : mean >= 105 ? 2 : 3;
    const above = busy(x0, y1, x1, h) > 0.02 * (x1 - x0) * Math.max(1, h - y1); // something stands below it
    const specky = covered > 0 && onlySpecks(x0, y0, x1, y1);
    free += covered === 0 || specky ? (tone + (above ? ABOVE : 0) + (specky ? SPECKS : 0)).toString(16) : '0';
    const price = covered / area + 0.01 * PLACES[k].cost;
    if (price < fewest) {
      fewest = price;
      least = k;
      leastTone = tone;
    }
  }
  return { free, least, leastTone };
}
