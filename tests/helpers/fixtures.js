import sharp from 'sharp';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/** Solid-colour test image with a dark stripe so orientation is visible. */
async function image(width, height, format, { density = 300, orientation, cmyk = false } = {}) {
  let pipeline = sharp({ create: { width, height, channels: 3, background: { r: 240, g: 230, b: 210 } } })
    .composite([{ input: { create: { width: Math.max(1, Math.round(width / 10)), height, channels: 3, background: { r: 30, g: 30, b: 30 } } }, left: 0, top: 0 }])
    .withMetadata({ density, ...(orientation ? { orientation } : {}) });
  if (cmyk) pipeline = pipeline.toColourspace('cmyk');
  pipeline = format === 'png' ? pipeline.png() : pipeline.jpeg({ quality: 85 });
  return pipeline.toBuffer();
}

async function samplePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const sizes = [[595.28, 841.89], [841.89, 595.28], [612, 792]];
  sizes.forEach(([w, h], i) => {
    const page = doc.addPage([w, h]);
    page.drawText(`Sample page ${i + 1}`, { x: 50, y: h - 80, size: 28, font, color: rgb(0.4, 0.1, 0.15) });
  });
  return Buffer.from(await doc.save());
}

export async function buildFixtures() {
  const portraitJpg = await image(600, 900, 'jpeg');
  const landscapePng = await image(1200, 800, 'png');
  const portraitPng = await image(500, 700, 'png', { density: 72 });
  const pdf = await samplePdf();
  return {
    portraitJpg,
    landscapePng,
    portraitPng,
    landscapeJpg: await image(1000, 600, 'jpeg'),
    // Stored landscape (900x600) but EXIF says "rotate 90°": should become a portrait page.
    exifRotatedJpg: await image(900, 600, 'jpeg', { orientation: 6 }),
    cmykJpg: await image(400, 600, 'jpeg', { cmyk: true }),
    pdf,
    corruptedPdf: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('this is not really a pdf body '.repeat(50)), Buffer.from('\n%%EOF')]),
    truncatedJpg: portraitJpg.subarray(0, Math.floor(portraitJpg.length / 3)),
    textFile: Buffer.from('hello, this is plain text'),
    empty: Buffer.alloc(0),
  };
}
