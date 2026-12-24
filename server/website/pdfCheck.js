import fs from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import { closeCachedDocument, openDocument } from '../imaging/pdfRenderer.js';

/**
 * Worker task: can a downloaded PDF be opened, and how many pages has it? The file is only
 * read, never changed. pdf-lib is asked first; a PDF it cannot read is given to PDF.js, which
 * repairs more kinds of damage, so a valid but unusual PDF is not refused.
 */
export async function checkPdf({ path }) {
  const bytes = await fs.readFile(path);
  let encrypted = false;
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    encrypted = doc.isEncrypted;
    const pages = doc.getPageCount();
    if (pages > 0) return { pages, encrypted };
  } catch {
    // try the second reader
  }
  try {
    const doc = await openDocument(path);
    if (doc.numPages > 0) return { pages: doc.numPages, encrypted };
    throw new Error('no pages');
  } catch (err) {
    throw new Error(/password/i.test(err.message) ? 'it needs a password to open' : 'no readable pages');
  } finally {
    await closeCachedDocument().catch(() => {});
  }
}
