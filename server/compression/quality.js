/**
 * Phase 7: is a smaller version of a page image still the same page to the reader?
 *
 * Every pixel of the candidate is compared with the image before compression, at full
 * resolution. Averages over the page would hide a lost pulli, so the decisive figures
 * are the worst places, not the means:
 *
 *   dot     largest change of the mean over any 3 × 3 pixels: a dot, a comma or a thin
 *           stroke cannot fade, grow or fill up without changing it
 *   tone    largest change of the mean over any 16 × 16 pixels: shading and photographs
 *   detail  structural similarity (SSIM) of the worst 64 × 64 pixel region
 *   psnr    signal-to-noise ratio of the page in dB
 *   peak    largest change of a single pixel
 */
export const LIMITS = Object.freeze({ dot: 14, tone: 4, detail: 0.9, psnr: 36, peak: 64 });

const C1 = (0.01 * 255) ** 2;
const C2 = (0.03 * 255) ** 2;

function compareChannel(a, b, width, height, offset, channels) {
  let peak = 0;
  let squares = 0;
  let dot = 0;
  let tone = 0;
  let worst = 1;
  const at = (x, y) => (y * width + x) * channels + offset;

  // 3 × 3 means of the difference, by sums over three rows.
  const rows = [0, 1, 2].map(() => new Int16Array(width));
  const column = new Int32Array(width);
  for (let y = 0; y < height; y += 1) {
    const row = rows[y % 3];
    for (let x = 0, i = at(0, y); x < width; x += 1, i += channels) {
      const d = b[i] - a[i];
      const size = d < 0 ? -d : d;
      if (size > peak) peak = size;
      squares += d * d;
      column[x] += d - row[x];
      row[x] = d;
    }
    if (y < 2) continue;
    for (let x = 2; x < width; x += 1) {
      const s = column[x] + column[x - 1] + column[x - 2];
      if (s > dot) dot = s;
      else if (-s > dot) dot = -s;
    }
  }

  // SSIM of 8 × 8 blocks, averaged over regions of 8 × 8 blocks; tone over 2 × 2 blocks.
  const bw = Math.max(1, Math.floor(width / 8));
  const bh = Math.max(1, Math.floor(height / 8));
  const ssim = new Float32Array(bw * bh);
  const shift = new Float32Array(bw * bh);
  for (let by = 0; by < bh; by += 1) {
    for (let bx = 0; bx < bw; bx += 1) {
      let sa = 0;
      let sb = 0;
      let saa = 0;
      let sbb = 0;
      let sab = 0;
      let n = 0;
      for (let y = by * 8; y < Math.min(height, by * 8 + 8); y += 1) {
        for (let x = bx * 8, i = at(x, y); x < Math.min(width, bx * 8 + 8); x += 1, i += channels) {
          const p = a[i];
          const q = b[i];
          sa += p;
          sb += q;
          saa += p * p;
          sbb += q * q;
          sab += p * q;
          n += 1;
        }
      }
      const ma = sa / n;
      const mb = sb / n;
      ssim[by * bw + bx] = ((2 * ma * mb + C1) * (2 * (sab / n - ma * mb) + C2)) / ((ma * ma + mb * mb + C1) * (saa / n - ma * ma + sbb / n - mb * mb + C2));
      shift[by * bw + bx] = mb - ma;
    }
  }
  const pool = (values, size, step, visit) => {
    for (let y = 0; y < bh; y += step) {
      for (let x = 0; x < bw; x += step) {
        let sum = 0;
        let n = 0;
        for (let j = y; j < Math.min(bh, y + size); j += 1) for (let i = x; i < Math.min(bw, x + size); i += 1, n += 1) sum += values[j * bw + i];
        visit(sum / n);
      }
    }
  };
  pool(ssim, 8, 4, (v) => { if (v < worst) worst = v; });
  pool(shift, 2, 1, (v) => { if (Math.abs(v) > tone) tone = Math.abs(v); });
  return { peak, squares, dot: dot / 9, tone, worst };
}

const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Compare two images of the same size (interleaved 8-bit samples). */
export function compareImages(a, b, { width, height, channels }) {
  const parts = Array.from({ length: channels }, (_, c) => compareChannel(a, b, width, height, c, channels));
  const max = (key) => Math.max(...parts.map((p) => p[key]));
  const mse = parts.reduce((sum, p) => sum + p.squares, 0) / (width * height * channels);
  const figures = {
    dot: round(max('dot'), 1),
    tone: round(max('tone'), 2),
    detail: round(Math.min(...parts.map((p) => p.worst)), 4),
    psnr: mse === 0 ? 99 : round(Math.min(99, 10 * Math.log10((255 * 255) / mse)), 1),
    peak: max('peak'),
  };
  const reasons = [];
  if (figures.dot > LIMITS.dot) reasons.push('small dots or thin strokes would change');
  if (figures.tone > LIMITS.tone) reasons.push('shades would shift');
  if (figures.detail < LIMITS.detail) reasons.push('fine detail would be lost');
  if (figures.psnr < LIMITS.psnr) reasons.push('too much compression noise');
  if (figures.peak > LIMITS.peak) reasons.push('single pixels would change strongly');
  return { ...figures, pass: reasons.length === 0, reasons };
}
