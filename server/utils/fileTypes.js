/**
 * File-type detection by content ("magic bytes"), never by extension alone.
 * A file is accepted only if its extension AND its content agree.
 */

export const FILE_KINDS = Object.freeze({ PDF: 'pdf', IMAGE: 'image' });

const TYPES = {
  pdf: { kind: FILE_KINDS.PDF, mime: 'application/pdf', extensions: ['.pdf'] },
  jpeg: { kind: FILE_KINDS.IMAGE, mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] },
  png: { kind: FILE_KINDS.IMAGE, mime: 'image/png', extensions: ['.png'] },
  tiff: { kind: FILE_KINDS.IMAGE, mime: 'image/tiff', extensions: ['.tif', '.tiff'] },
};

export const ACCEPTED_EXTENSIONS = Object.values(TYPES).flatMap((t) => t.extensions);

export function extensionOf(fileName) {
  const match = /\.[^.\\/]+$/.exec(String(fileName ?? ''));
  return match ? match[0].toLowerCase() : '';
}

export function isAcceptedExtension(fileName) {
  return ACCEPTED_EXTENSIONS.includes(extensionOf(fileName));
}

/** Detect the real type from the first bytes of a file. Returns a key of TYPES or null. */
export function sniffType(head) {
  if (!head || head.length < 4) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) {
    return 'png';
  }
  // TIFF: "II*\0" (little-endian), "MM\0*" (big-endian), or BigTIFF "II+\0" / "MM\0+".
  if (
    (head[0] === 0x49 && head[1] === 0x49 && (head[2] === 0x2a || head[2] === 0x2b) && head[3] === 0x00) ||
    (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && (head[3] === 0x2a || head[3] === 0x2b))
  ) {
    return 'tiff';
  }
  // PDF spec allows up to 1024 bytes of junk before the %PDF- header.
  const window = head.subarray(0, Math.min(head.length, 1024)).toString('latin1');
  if (window.includes('%PDF-')) return 'pdf';
  return null;
}

export function typeInfo(key) {
  return TYPES[key] ?? null;
}

/** Which type the extension claims, e.g. '.jpg' -> 'jpeg'. */
export function typeForExtension(fileName) {
  const ext = extensionOf(fileName);
  return Object.keys(TYPES).find((k) => TYPES[k].extensions.includes(ext)) ?? null;
}
