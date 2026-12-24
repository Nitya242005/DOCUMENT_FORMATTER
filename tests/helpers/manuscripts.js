import sharp from 'sharp';

/**
 * Synthetic manuscript pages with exact ground truth.
 *
 * Real Tamil text (Thirukkural, chapter 1, public domain) is rendered with
 * the system Tamil font, then degraded in controlled ways that mimic real
 * scans. Because the clean ink mask is known, readability before and after
 * processing can be *measured* (F-measure against the true text), rather
 * than judged by how dark a page looks.
 */

export const KURAL = [
  'அகர முதல எழுத்தெல்லாம் ஆதி\nபகவன் முதற்றே உலகு.',
  'கற்றதனால் ஆய பயனென்கொல் வாலறிவன்\nநற்றாள் தொழாஅர் எனின்.',
  'மலர்மிசை ஏகினான் மாணடி சேர்ந்தார்\nநிலமிசை நீடுவாழ் வார்.',
  'வேண்டுதல் வேண்டாமை இலானடி சேர்ந்தார்க்கு\nயாண்டும் இடும்பை இல.',
  'இருள்சேர் இருவினையும் சேரா இறைவன்\nபொருள்சேர் புகழ்புரிந்தார் மாட்டு.',
  'பொறிவாயில் ஐந்தவித்தான் பொய்தீர் ஒழுக்க\nநெறிநின்றார் நீடுவாழ் வார்.',
  'தனக்குவமை இல்லாதான் தாள்சேர்ந்தார்க் கல்லால்\nமனக்கவலை மாற்றல் அரிது.',
  'அறவாழி அந்தணன் தாள்சேர்ந்தார்க் கல்லால்\nபிறவாழி நீந்தல் அரிது.',
  'கோளில் பொறியின் குணமிலவே எண்குணத்தான்\nதாளை வணங்காத் தலை.',
  'பிறவிப் பெருங்கடல் நீந்துவர் நீந்தார்\nஇறைவன் அடிசேரா தார்.',
];

export const PUNCTUATION_LINE = 'குறள் 1–10 (அதிகாரம்: கடவுள் வாழ்த்து); ஃ, ஔ, ௐ — “வாழ்க!” ? : ;';

export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rand) {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
}

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Render the page's text layer: returns alpha (0..255) at page size. */
async function renderText({ width, height, dpi, pt, margin, lines }) {
  const markup = lines.map(escape).join('\n\n');
  const { data, info } = await sharp({
    text: { text: markup, font: `Nirmala UI ${pt}`, dpi, width: width - 2 * margin, spacing: Math.round(pt * dpi / 72 * 0.35), rgba: true },
  }).raw().toBuffer({ resolveWithObject: true });
  const alpha = new Uint8Array(width * height);
  const h = Math.min(info.height, height - margin);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < Math.min(info.width, width - margin); x += 1) {
      alpha[(y + margin) * width + x + margin] = data[(y * info.width + x) * 4 + 3];
    }
  }
  return alpha;
}

/** Smooth random field in [0, 1] (stains, uneven fading). */
async function lowFrequencyField(width, height, cells, rand) {
  const gw = cells;
  const gh = Math.max(2, Math.round(cells * height / width));
  const grid = Uint8Array.from({ length: gw * gh }, () => Math.round(rand() * 255));
  const out = await sharp(grid, { raw: { width: gw, height: gh, channels: 1 } }).resize(width, height, { fit: 'fill', kernel: 'cubic' }).blur(Math.max(1, width / cells / 3)).toColourspace('b-w').raw().toBuffer();
  return Float32Array.from(out, (v) => v / 255);
}

/**
 * Page recipes. `expect` is the category the classifier should choose.
 * Colours are [r, g, b]. `ink` may be a function of (x, y) for uneven fading.
 */
export const PAGE_TYPES = {
  'clean-bw': { expect: 'minimal', paper: [253, 253, 253], ink: [12, 12, 12], noise: 2 },
  grayscale: { expect: 'grayscale', paper: [196, 196, 196], ink: [70, 70, 70], noise: 4, blur: 0.6 },
  pale: { expect: 'faded', paper: [246, 246, 244], ink: [178, 178, 176], noise: 3 },
  'faded-partial': { expect: 'faded', paper: [240, 240, 238], ink: (x, y, w, h) => 40 + 170 * (y / h), noise: 3 },
  'yellow-aged': { expect: 'aged', paper: [224, 202, 150], ink: [92, 62, 40], noise: 5, stains: 0.18 },
  uneven: { expect: 'illumination', paper: [238, 238, 236], ink: [30, 30, 30], noise: 3, shadow: true },
  'dense-small': { expect: 'grayscale', paper: [228, 228, 226], ink: [45, 45, 45], noise: 3, pt: 7, repeat: 3 },
  dark: { expect: 'exposure', paper: [128, 126, 122], ink: [28, 28, 28], noise: 4 },
  'low-res': { expect: null, paper: [232, 230, 226], ink: [50, 50, 50], noise: 3, dpi: 100 },
};

/**
 * Build one synthetic page. Returns { rgb (PNG buffer), truth (Uint8Array 0/1), width, height, type }.
 */
export async function buildPage(type, { seed = 7, scale = 1 } = {}) {
  const spec = PAGE_TYPES[type];
  const dpi = Math.round((spec.dpi ?? 300) * scale);
  const width = Math.round(5.83 * dpi); // A5
  const height = Math.round(8.27 * dpi);
  const margin = Math.round(0.45 * dpi);
  const lines = [];
  for (let r = 0; r < (spec.repeat ?? 1); r += 1) lines.push(...KURAL.slice(0, spec.repeat ? 10 : 7));
  lines.push(PUNCTUATION_LINE);
  const alpha = await renderText({ width, height, dpi, pt: spec.pt ?? 13, margin, lines });

  const rand = rng(seed);
  const stain = spec.stains ? await lowFrequencyField(width, height, 9, rand) : null;
  const rgb = new Uint8Array(width * height * 3);
  const truth = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const a = alpha[i] / 255;
      truth[i] = alpha[i] >= 128 ? 1 : 0;
      let illum = 1;
      if (spec.shadow) {
        // Book-gutter shadow on the left plus a soft vignette.
        const gx = x / width;
        illum = 0.5 + 0.5 * Math.min(1, gx / 0.45) ** 0.8;
        const dx = gx - 0.5;
        const dy = y / height - 0.5;
        illum *= 1 - 0.25 * (dx * dx + dy * dy) * 2;
      }
      const inkV = typeof spec.ink === 'function' ? spec.ink(x, y, width, height) : null;
      for (let c = 0; c < 3; c += 1) {
        let paper = spec.paper[c];
        if (stain) paper -= spec.stains * 255 * Math.max(0, stain[i] - 0.45) * (c === 2 ? 1.6 : 1);
        const ink = inkV ?? spec.ink[c];
        rgb[i * 3 + c] = Math.max(0, Math.min(255, Math.round((paper * (1 - a) + ink * a) * illum + gaussian(rand) * spec.noise)));
      }
    }
  }
  let img = sharp(rgb, { raw: { width, height, channels: 3 } });
  if (spec.blur) img = img.blur(spec.blur);
  const png = await img.png().toBuffer();
  return { png, truth, width, height, type, expect: spec.expect };
}

/** F-measure of a binarisation (1 = ink) against ground truth. */
export function fMeasure(binary, truth) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < truth.length; i += 1) {
    if (binary[i] && truth[i]) tp += 1;
    else if (binary[i]) fp += 1;
    else if (truth[i]) fn += 1;
  }
  const precision = tp / Math.max(1, tp + fp);
  const recall = tp / Math.max(1, tp + fn);
  return { f: (2 * precision * recall) / Math.max(1e-9, precision + recall), precision, recall };
}
