export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.tif', '.tiff'];
export const PDF_EXTENSIONS = ['.pdf'];
const ALL = [...PDF_EXTENSIONS, ...IMAGE_EXTENSIONS];

export function extensionOf(name) {
  const m = /\.[^.\\/]+$/.exec(name || '');
  return m ? m[0].toLowerCase() : '';
}

export function kindOf(name) {
  const ext = extensionOf(name);
  if (PDF_EXTENSIONS.includes(ext)) return 'pdf';
  if (IMAGE_EXTENSIONS.includes(ext)) return 'image';
  return null;
}

/** Quick identity used to catch the same file being picked twice (the server also compares content hashes). */
export const fileSignature = (file) => `${file.name}|${file.size}|${file.lastModified}`;

const HIDDEN_SYSTEM_FILES = /^(\.|thumbs\.db$|desktop\.ini$)/i;

/**
 * Client-side pre-check of a selection, so obvious problems are reported
 * instantly without uploading anything. Returns { accepted, rejected, skipped }.
 *
 * Rules: PDFs (each is processed on its own), or any number of images (combined into one PDF);
 * never both.
 */
export function screenSelection(entries, existingItems, limits, { fromFolder = false } = {}) {
  const accepted = [];
  const rejected = [];
  const skipped = [];
  const existingSignatures = new Set(existingItems.map((i) => i.signature));
  const existingHasPdf = existingItems.some((i) => i.kind === 'pdf');
  const existingHasImages = existingItems.some((i) => i.kind === 'image');
  const seen = new Set();

  const candidates = [];
  for (const entry of entries) {
    const { file } = entry;
    if (fromFolder && HIDDEN_SYSTEM_FILES.test(file.name)) {
      skipped.push(file.name);
      continue;
    }
    const kind = kindOf(file.name);
    if (!kind) {
      if (fromFolder) skipped.push(entry.relativePath || file.name);
      else rejected.push({ name: file.name, reason: `Unsupported format${extensionOf(file.name) ? ` (${extensionOf(file.name)})` : ''}. Only PDF, JPG, JPEG, PNG and TIF/TIFF are accepted.` });
      continue;
    }
    if (file.size === 0) {
      rejected.push({ name: file.name, reason: 'The file is empty (0 bytes).' });
      continue;
    }
    const sig = fileSignature(file);
    if (existingSignatures.has(sig) || seen.has(sig)) {
      rejected.push({ name: file.name, reason: 'Already added, so it was skipped.', duplicate: true });
      continue;
    }
    seen.add(sig);
    candidates.push({ ...entry, kind, signature: sig });
  }

  const pdfs = candidates.filter((c) => c.kind === 'pdf');
  const images = candidates.filter((c) => c.kind === 'image');

  if (existingHasPdf) {
    // More PDFs are welcome; images are not mixed with PDFs.
    for (const c of images) rejected.push({ name: c.file.name, reason: 'PDFs are already uploaded. Images cannot be combined with PDFs. Remove the PDFs or reset to upload images.' });
    accepted.push(...pdfs);
  } else if (pdfs.length > 0 && (existingHasImages || images.length > 0)) {
    const reason = existingHasImages
      ? 'PDFs cannot be combined with images. Remove the images or reset to upload PDFs.'
      : 'PDFs cannot be combined with images. Upload the PDFs on their own.';
    for (const c of pdfs) rejected.push({ name: c.file.name, reason });
    accepted.push(...images);
  } else {
    accepted.push(...candidates);
  }

  if (limits.maxFilesPerBatch && existingItems.length + accepted.length > limits.maxFilesPerBatch) {
    const room = Math.max(0, limits.maxFilesPerBatch - existingItems.length);
    for (const c of accepted.splice(room)) rejected.push({ name: c.file.name, reason: `The limit is ${limits.maxFilesPerBatch} files per document.` });
  }
  return { accepted, rejected, skipped };
}

/** Client-side check for the website URL field (the server validates again). */
export function checkUrlShape(value) {
  const v = (value || '').trim();
  if (!v) return 'Please enter a website URL.';
  if (/\s/.test(v)) return 'A URL cannot contain spaces.';
  return null;
}
