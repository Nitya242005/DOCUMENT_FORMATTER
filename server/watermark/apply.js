import fs from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import {
  PDFArray, PDFBool, PDFName, PDFOperator, PDFRawStream, PDFStream, decodePDFRawStream,
  beginText, endText, popGraphicsState, pushGraphicsState, setFillingGrayscaleColor, setFontAndSize, setGraphicsState, setTextMatrix, showText,
} from 'pdf-lib';
import { FONT_PATH, OPACITY, TONES, WATERMARK_TEXT } from './layout.js';

/** Private page entry that marks a page of ours, so that it never gets a second watermark. */
const MARKER = PDFName.of('CICTWatermark');
const FONT_KEY = PDFName.of('CICTWatermarkFont');
const STATE_KEY = PDFName.of('CICTWatermarkState');

export const isWatermarked = (page) => page.node.get(MARKER) === PDFBool.True;

/** The visible part of a page and its rotation; width and height as the reader sees them. */
export function visiblePage(page) {
  const m = page.getMediaBox();
  const c = page.getCropBox();
  const x = Math.max(m.x, c.x);
  const y = Math.max(m.y, c.y);
  const w = Math.min(m.x + m.width, c.x + c.width) - x;
  const h = Math.min(m.y + m.height, c.y + c.height) - y;
  const box = w > 0 && h > 0 ? { x, y, width: w, height: h } : m;
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  const turned = rotation === 90 || rotation === 270;
  return { box, rotation, width: turned ? box.height : box.width, height: turned ? box.width : box.height };
}

/** Text matrix for a point given as seen by the reader (from the bottom left of the displayed page). */
function matrixAt({ box, rotation }, u, v) {
  if (rotation === 90) return [0, 1, -1, 0, box.x + box.width - v, box.y + u];
  if (rotation === 180) return [-1, 0, 0, -1, box.x + box.width - u, box.y + box.height - v];
  if (rotation === 270) return [0, -1, 1, 0, box.x + v, box.y + box.height - u];
  return [1, 0, 0, 1, box.x + u, box.y + v];
}

export async function prepareWatermark(doc) {
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await fs.readFile(FONT_PATH), { subset: true });
  const state = doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: OPACITY, BM: 'Normal', SMask: 'None' }));
  return { font, state, text: font.encodeText(WATERMARK_TEXT) };
}

/** Add the watermark to one page as real text, on top of everything already there. */
export function drawWatermark(page, mark, { box, tone }) {
  const view = visiblePage(page);
  page.node.setFontDictionary(FONT_KEY, mark.font.ref);
  page.node.setExtGState(STATE_KEY, mark.state);
  page.pushOperators(
    // Marked as an artefact, so that readers can tell it from the page's own text.
    PDFOperator.of('BDC', [PDFName.of('Artifact'), page.doc.context.obj({ Type: 'Pagination', Subtype: 'Watermark' })]),
    pushGraphicsState(),
    setGraphicsState(STATE_KEY),
    setFillingGrayscaleColor(TONES[tone].grey),
    beginText(),
    setFontAndSize(FONT_KEY, box.size),
    setTextMatrix(...matrixAt(view, box.x, box.y)),
    showText(mark.text),
    endText(),
    popGraphicsState(),
    PDFOperator.of('EMC'),
  );
  page.node.set(MARKER, PDFBool.True);
}

/**
 * Some PDFs leave their drawing state changed at the end of a page, which would shift
 * whatever is added. Wrap the page's own drawing in a form, which always restores
 * the state. The drawing instructions themselves stay as they are.
 */
export function isolateContent(doc, page) {
  const { context } = doc;
  const contents = context.lookup(page.node.get(PDFName.of('Contents')));
  const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => context.lookup(ref)) : [contents];
  const chunks = [];
  for (const s of streams) {
    if (!(s instanceof PDFStream)) continue;
    chunks.push(s instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(s).decode()) : Buffer.from(s.getContents()), Buffer.from('\n'));
  }
  const m = page.getMediaBox();
  const form = context.flateStream(Buffer.concat(chunks), {
    Type: 'XObject', Subtype: 'Form', BBox: [m.x, m.y, m.x + m.width, m.y + m.height], Resources: page.node.Resources() ?? {},
  });
  page.node.set(PDFName.of('Resources'), context.obj({ XObject: { CICTPage: context.register(form) } }));
  page.node.set(PDFName.of('Contents'), context.register(context.flateStream('q /CICTPage Do Q')));
}
