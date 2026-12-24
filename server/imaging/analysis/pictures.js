import sharp from 'sharp';

/**
 * Does this page carry pictures (photographs, illustrations, shaded artwork)?
 *
 * Every automatic method turns the page into grayscale and flattens its background, which is
 * right for text but wipes out photographs: faded photos fade to white, colour is lost and the
 * edge cleaner fills parts of the picture. A page with pictures is therefore kept as scanned
 * in the automatic mode; the person can still choose a method for it by hand.
 *
 * The measure works on a copy about 600 px across, split into 12 px blocks. For each block it
 * takes the brightness of its lightest part (the 90th percentile), which on a text page is the
 * paper itself, whatever ink the block holds. On a text page — clean, aged, stained or unevenly
 * lit — that "paper level" changes smoothly from block to block. Inside a picture it jumps
 * about. `rough` is the share of blocks (inside an 8% margin, so borders and scanner background
 * do not count) whose paper level differs from the median of its 5 × 5 neighbours by at least
 * max(6, 8% of the page's contrast).
 *
 * Calibration (final audit): synthetic test pages 0.065 at most, real manuscript pages 0.012 at
 * most, printed pages with photographs 0.11 – 0.54. The threshold 0.10 leaves a margin above
 * every text page.
 *
 * Large printed colour areas (such as light-blue text boxes) are kept too: the methods take them
 * for shadow and leave dark bands along their edges. `colour` is the share of 12 px blocks whose
 * average colour has a chroma of at least 14 and a hue more than 40° away from the paper's own
 * tint (the tint of the lighter half of the blocks, when most of them are tinted; so yellowed or
 * coloured paper does not count). Calibration: synthetic pages 0.007 at most (stamps), a small
 * colour illustration 0.038, real manuscript pages 0; printed pages with tinted boxes 0.08 – 0.7.
 */
export const PICTURE_ROUGHNESS = 0.1;
export const COLOUR_AREA = 0.08;

const SIDE = 600;
const BLOCK = 12;

export async function measurePictures({ rgb, width, height }) {
  const { data, info } = await sharp(rgb, { raw: { width, height, channels: 3 }, limitInputPixels: false })
    .resize({ width: SIDE, height: SIDE, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const channels = info.channels;
  const n = W * H;
  const luma = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const j = i * channels;
    luma[i] = Math.round(0.2126 * data[j] + 0.7152 * data[j + 1] + 0.0722 * data[j + 2]);
  }
  const bw = Math.floor(W / BLOCK);
  const bh = Math.floor(H / BLOCK);
  if (bw < 10 || bh < 10) return { rough: 0, colour: 0, picturePage: false, reason: null };

  const sorted = Uint8Array.from(luma).sort();
  const ink = sorted[Math.floor(n * 0.03)];
  const level = new Float32Array(bw * bh);
  const block = new Uint8Array(BLOCK * BLOCK);
  for (let by = 0; by < bh; by += 1) {
    for (let bx = 0; bx < bw; bx += 1) {
      let k = 0;
      for (let y = by * BLOCK; y < by * BLOCK + BLOCK; y += 1) {
        for (let x = bx * BLOCK; x < bx * BLOCK + BLOCK; x += 1) block[k++] = luma[y * W + x];
      }
      block.sort();
      level[by * bw + bx] = block[Math.floor(BLOCK * BLOCK * 0.9)];
    }
  }
  const x0 = Math.floor(bw * 0.08);
  const x1 = Math.ceil(bw * 0.92);
  const y0 = Math.floor(bh * 0.08);
  const y1 = Math.ceil(bh * 0.92);
  const inner = [];
  for (let by = y0; by < y1; by += 1) for (let bx = x0; bx < x1; bx += 1) inner.push(level[by * bw + bx]);
  const paper = Float32Array.from(inner).sort()[Math.floor(inner.length / 2)];
  const step = Math.max(6, 0.08 * Math.max(30, paper - ink));

  let rough = 0;
  const near = [];
  for (let by = y0; by < y1; by += 1) {
    for (let bx = x0; bx < x1; bx += 1) {
      near.length = 0;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const yy = by + dy;
          const xx = bx + dx;
          if (yy >= 0 && xx >= 0 && yy < bh && xx < bw) near.push(level[yy * bw + xx]);
        }
      }
      near.sort((a, b) => a - b);
      if (Math.abs(level[by * bw + bx] - near[near.length >> 1]) >= step) rough += 1;
    }
  }
  const share = rough / inner.length;
  const colour = colourArea(data, W, channels, bw, bh);
  const reason = share >= PICTURE_ROUGHNESS ? 'pictures' : colour >= COLOUR_AREA ? 'colour' : null;
  return { rough: Number(share.toFixed(3)), colour, picturePage: reason !== null, reason };
}

function hueOf(r, g, b) {
  const max = Math.max(r, g, b);
  const c = max - Math.min(r, g, b);
  if (!c) return 0;
  let h = max === r ? ((g - b) / c) % 6 : max === g ? (b - r) / c + 2 : (r - g) / c + 4;
  if (h < 0) h += 6;
  return h * 60;
}

const hueGap = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

/** Share of blocks with a clear colour other than the paper's own tint. */
function colourArea(data, W, channels, bw, bh) {
  const blocks = [];
  const k = BLOCK * BLOCK;
  for (let by = 0; by < bh; by += 1) {
    for (let bx = 0; bx < bw; bx += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = by * BLOCK; y < by * BLOCK + BLOCK; y += 1) {
        for (let x = bx * BLOCK; x < bx * BLOCK + BLOCK; x += 1) {
          const j = (y * W + x) * channels;
          r += data[j];
          g += data[j + 1];
          b += data[j + 2];
        }
      }
      r /= k;
      g /= k;
      b /= k;
      blocks.push({ r, g, b, l: 0.299 * r + 0.587 * g + 0.114 * b, c: Math.max(r, g, b) - Math.min(r, g, b) });
    }
  }
  const light = blocks.slice().sort((p, q) => q.l - p.l).slice(0, Math.floor(blocks.length / 2));
  let sx = 0;
  let sy = 0;
  let tinted = 0;
  for (const p of light) {
    if (p.c < 10) continue;
    const h = (hueOf(p.r, p.g, p.b) * Math.PI) / 180;
    sx += Math.cos(h);
    sy += Math.sin(h);
    tinted += 1;
  }
  const paperHue = tinted > 0.5 * light.length ? ((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360 : null;
  let coloured = 0;
  for (const p of blocks) {
    if (p.c < 14) continue;
    if (paperHue === null || hueGap(hueOf(p.r, p.g, p.b), paperHue) > 40) coloured += 1;
  }
  return Number((coloured / blocks.length).toFixed(3));
}
