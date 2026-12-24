import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { PDFDocument, PDFName, PDFRawStream, StandardFonts, degrees, grayscale } from 'pdf-lib';
import { renderPdfPage, closeCachedDocument } from '../../server/imaging/pdfRenderer.js';
import { findWatermarks } from '../../server/watermark/pdfTasks.js';
import { TEXT_HEIGHT } from '../../server/watermark/layout.js';

export const SIZES = { a4: [595.28, 841.89], a5: [419.53, 595.28], letter: [612, 792], landscape: [841.89, 595.28], palmLeaf: [1190, 170], square: [500, 500] };

const TAMIL = ['அகர முதல எழுத்தெல்லாம் ஆதி', 'பகவன் முதற்றே உலகு.', 'கற்றதனால் ஆய பயனென்கொல் வாலறிவன்', 'நற்றாள் தொழாஅர் எனின்.'];

/** A page image with Tamil text. `bottom`: what stands at the bottom of the page. */
export async function pageImage({ width = 1240, height = 1754, bottom = 'nothing', density = 150, paper = 252 } = {}) {
  const u = height / 1754;
  const line = (t, y, size = 34, anchor = 'start', x = 0.12) => `<text x="${x * width}" y="${y}" font-size="${size * u}" text-anchor="${anchor}" font-family="Nirmala UI, Latha, sans-serif" fill="#1c1c1c">${t}</text>`;
  const body = (to) => {
    const out = [];
    for (let i = 0, y = 0.08 * height; y < to; i += 1, y += 62 * u) out.push(line(TAMIL[i % 4], y));
    return out.join('');
  };
  const parts = {
    nothing: () => body(0.8 * height),
    pageNumber: () => body(0.8 * height) + line('– 128 –', height - 30 * u, 30, 'middle', 0.5),
    footnotes: () => `${body(0.7 * height)}<rect x="${0.12 * width}" y="${0.87 * height}" width="${0.3 * width}" height="2" fill="#444"/>${[0.9, 0.92, 0.94, 0.96, 0.98].map((f, i) => line(`${i + 1}. ${TAMIL[i % 4]} ${TAMIL[(i + 1) % 4]}`, f * height, 22)).join('')}`,
    closeToEdge: () => body(0.97 * height),
    faintNote: () => `${body(0.7 * height)}<text x="${width / 2}" y="${height - 36 * u}" font-size="${26 * u}" text-anchor="middle" font-family="Nirmala UI" fill="#cfcfcf">${TAMIL[2]}</text>`,
    picture: () => {
      let s = '';
      for (let i = 0; i < 900; i += 1) s += `<circle cx="${(i * 73.7) % width}" cy="${(i * 191.3) % height}" r="${12 + (i % 23)}" fill="rgb(${(i * 37) % 255},${(i * 37) % 255},${(i * 37) % 255})"/>`;
      return s;
    },
  };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="rgb(${paper},${paper},${paper})"/>${parts[bottom]()}</svg>`;
  return sharp(Buffer.from(svg), { limitInputPixels: false }).toColourspace('srgb').removeAlpha().withMetadata({ density }).png().toBuffer();
}

/**
 * A PDF from page descriptions: { size: [w, h], text?, footer?, rotate?, crop?, image?, unbalanced? }.
 */
export async function makePdf(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  for (const p of pages) {
    const page = doc.addPage(p.size);
    const [w, h] = p.size;
    if (p.image) page.drawImage(await doc.embedPng(p.image), { x: 0, y: 0, width: w, height: h });
    if (p.text) page.drawText(p.text, { x: w * 0.12, y: h * 0.7, size: 14, font, color: grayscale(0.1) });
    if (p.footer) page.drawText(p.footer, { x: (w - font.widthOfTextAtSize(p.footer, 10)) / 2, y: 20, size: 10, font });
    if (p.rotate) page.setRotation(degrees(p.rotate));
    if (p.crop) page.setCropBox(...p.crop);
    if (p.unbalanced) {
      // Moves and shrinks the drawing space and never restores it, as some generators do.
      page.node.addContentStream(doc.context.register(doc.context.flateStream('Q q 0.5 0 0 0.5 90 130 cm q')));
    }
  }
  return Buffer.from(await doc.save());
}

/** The watermarks found in a PDF, per page, read back with pdf.js. */
export const readBack = (path) => findWatermarks({ path });

/**
 * Compare two PDFs page by page as they are displayed: the largest change outside the
 * watermark, and the darkest page value and largest change inside it.
 */
export async function comparePages(before, after, { dpi = 110 } = {}) {
  const hits = await readBack(after);
  const load = async (path) => {
    const pages = [];
    for (let i = 0; i < hits.length; i += 1) pages.push(await renderPdfPage(path, i, dpi));
    await closeCachedDocument();
    return pages;
  };
  const a = await load(before);
  const b = await load(after);
  return hits.map((found, i) => {
    const { width: w, height: h } = a[i];
    const out = { found: found.length, sameSize: w === b[i].width && h === b[i].height && a[i].pageWidthPt === b[i].pageWidthPt && a[i].pageHeightPt === b[i].pageHeightPt, outside: 0, inside: 0, contentUnder: 0 };
    if (!out.sameSize) return out;
    const m = found[0];
    const size = m ? (m.width * w) / 15.116 : 0;
    const box = m ? [m.x * w - 2, h - m.y * h - TEXT_HEIGHT * size - 2, (m.x + m.width) * w + 2, h - m.y * h + 3] : [0, 0, 0, 0];
    let paper = 0;
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) paper = Math.max(paper, a[i].rgb[(y * w + x) * 3]);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const k = (y * w + x) * 3;
        const change = Math.abs(a[i].rgb[k] - b[i].rgb[k]);
        if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) {
          out.inside = Math.max(out.inside, change);
          out.contentUnder = Math.max(out.contentUnder, paper - a[i].rgb[k]);
        } else out.outside = Math.max(out.outside, change);
      }
    }
    return { ...out, mark: m };
  });
}

/** Fingerprints of all image streams of a PDF, in order of their content. */
export async function imageStreams(bytes) {
  const doc = await PDFDocument.load(bytes);
  return doc.context.enumerateIndirectObjects().map(([, o]) => o)
    .filter((o) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype'))?.toString() === '/Image')
    .map((o) => createHash('sha256').update(o.contents).digest('hex'))
    .sort();
}

/** A small permission-protected PDF (40-bit RC4, empty user password), as many scanners write them. */
export function protectedPdf() {
  const pad = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
  const md5 = (...parts) => createHash('md5').update(Buffer.concat(parts)).digest();
  const rc4 = (key, data) => { // written out, because current OpenSSL versions no longer offer it
    const s = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (let i = 0, j = 0; i < 256; i += 1) {
      j = (j + s[i] + key[i % key.length]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
    }
    let i = 0;
    let j = 0;
    return Buffer.from(data.map((v) => {
      i = (i + 1) & 255;
      j = (j + s[i]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
      return v ^ s[(s[i] + s[j]) & 255];
    }));
  };
  const id = Buffer.alloc(16, 7);
  const permissions = -44;
  const p = Buffer.alloc(4);
  p.writeInt32LE(permissions);
  const owner = rc4(md5(Buffer.concat([Buffer.from('owner'), pad]).subarray(0, 32)).subarray(0, 5), pad);
  const key = md5(pad, owner, p, id).subarray(0, 5);
  const user = rc4(key, pad);
  const objectKey = (n) => md5(key, Buffer.from([n, 0, 0, 0, 0])).subarray(0, 10);
  const content = rc4(objectKey(4), Buffer.from('BT /F1 24 Tf 72 700 Td (Protected page) Tj ET'));
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`), content, Buffer.from('\nendstream')]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> /P ${permissions} >>`,
  ];
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let at = chunks[0].length;
  objects.forEach((o, i) => {
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o), Buffer.from('\nendobj\n')]);
    offsets.push(at);
    at += chunk.length;
    chunks.push(chunk);
  });
  const hex = id.toString('hex');
  chunks.push(Buffer.from(`xref\n0 7\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 7 /Root 1 0 R /Encrypt 6 0 R /ID [<${hex}> <${hex}>] >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(chunks);
}
