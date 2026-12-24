import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import { buildPage } from './helpers/manuscripts.js';
import { renderPdfPage, closeCachedDocument } from '../server/imaging/pdfRenderer.js';

/** The CCITT G4 strips of a black & white TIFF, as scanners store them in PDFs. */
function tiffStrips(buf) {
  const le = buf.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const ifd = u32(4);
  const tags = new Map();
  for (let k = 0; k < u16(ifd); k += 1) {
    const e = ifd + 2 + k * 12;
    const size = u16(e + 2) === 3 ? 2 : 4;
    const count = u32(e + 4);
    const at = count * size <= 4 ? e + 8 : u32(e + 8);
    tags.set(u16(e), Array.from({ length: Math.min(count, 100000) }, (_, i) => (size === 2 ? u16(at + i * 2) : u32(at + i * 4))));
  }
  assert.equal(tags.get(259)[0], 4, 'the TIFF uses CCITT G4');
  const rows = tags.get(278)?.[0] ?? tags.get(257)[0];
  return { rows, photometric: tags.get(262)[0], strips: tags.get(273).map((o, i) => buf.subarray(o, o + tags.get(279)[i])) };
}

let dir;
before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-pdf-')); });
after(async () => {
  await closeCachedDocument();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('scanned PDF pages', () => {
  it('renders fax-compressed (CCITT) scans with all their text', async () => {
    const page = await buildPage('clean-bw');
    const bw = sharp(page.png).greyscale().threshold(128);
    const { data: raw, info } = await bw.clone().toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    const { rows, photometric, strips } = tiffStrips(await bw.clone().toColourspace('b-w').tiff({ compression: 'ccittfax4', bitdepth: 1 }).toBuffer());
    const doc = await PDFDocument.create();
    const p = doc.addPage([419.76, 595.44]);
    const names = {};
    const ops = [];
    const scale = 595.44 / info.height;
    strips.forEach((bytes, i) => {
      const h = Math.min(rows, info.height - i * rows);
      const parms = doc.context.obj({ K: -1, Columns: info.width, Rows: h, BlackIs1: photometric === 1 });
      const image = doc.context.stream(Uint8Array.from(bytes), { Type: 'XObject', Subtype: 'Image', Width: info.width, Height: h, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'CCITTFaxDecode', DecodeParms: parms });
      names[`S${i}`] = doc.context.register(image);
      ops.push(`q 419.76 0 0 ${h * scale} 0 ${595.44 - (i * rows + h) * scale} cm /S${i} Do Q`);
    });
    p.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: names }));
    p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(ops.join('\n'))));
    const file = path.join(dir, 'fax.pdf');
    await fs.writeFile(file, await doc.save());
    const r = await renderPdfPage(file, 0, 300);
    let expected = 0;
    for (const v of raw) if (v < 128) expected += 1;
    let dark = 0;
    for (let i = 0; i < r.rgb.length; i += 3) if (r.rgb[i] < 128) dark += 1;
    assert.ok(expected > 10000);
    assert.ok(Math.abs(dark / expected - 1) < 0.1, `dark pixels: ${dark}, expected about ${expected}`);
  });

  it('reports a scan it cannot read instead of passing on an empty page', async () => {
    const doc = await PDFDocument.create();
    const p = doc.addPage([400, 600]);
    const broken = doc.context.stream(new Uint8Array(500).fill(7), { Type: 'XObject', Subtype: 'Image', Width: PDFNumber.of(800), Height: PDFNumber.of(1200), BitsPerComponent: 8, ColorSpace: 'DeviceGray', Filter: 'JPXDecode' });
    p.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im0: doc.context.register(broken) } }));
    p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q 400 0 0 600 0 0 cm /Im0 Do Q')));
    doc.addPage([400, 600]); // a page that really is empty
    const file = path.join(dir, 'broken.pdf');
    await fs.writeFile(file, await doc.save());
    await assert.rejects(renderPdfPage(file, 0, 150), /could not be read/);
    assert.equal((await renderPdfPage(file, 1, 150)).width, 833);
  });
});
