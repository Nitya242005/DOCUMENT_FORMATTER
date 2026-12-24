/**
 * File names inside the ZIP. Names come from websites, so they are treated as untrusted:
 * no folders, no ".." or drive letters, no control characters, no names that Windows reserves,
 * a sensible length, and always ".pdf" at the end. Tamil and other scripts are kept.
 */

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const MAX_BYTES = 180; // in UTF-8, well below the limits of common file systems

function cutToBytes(text, max) {
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/** A safe name for one part of a path (a file or folder name), without extension handling. */
export function safePart(input, fallback = 'document') {
  let name = String(input ?? '').normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2066-\u2069\ufeff]/g, '') // control and direction characters
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, ''); // no leading dots (hidden files, "..") and no trailing dots or spaces (Windows)
  name = cutToBytes(name, MAX_BYTES).trim().replace(/[.\s]+$/g, '');
  if (!name || RESERVED.test(name.split('.')[0])) name = name ? `_${name}` : fallback;
  return name;
}

/** A safe PDF file name. */
export function safePdfName(input, fallback = 'document') {
  let base = String(input ?? '').normalize('NFC').trim();
  base = base.replace(/(\.pdf)+$/i, '');
  base = safePart(base, fallback);
  return `${cutToBytes(base, MAX_BYTES - 4).replace(/[.\s]+$/g, '') || fallback}.pdf`;
}

/** The file name a server gives in Content-Disposition (RFC 6266; filename* in UTF-8 first), or null. */
export function nameFromDisposition(header) {
  if (!header) return null;
  const star = /filename\*\s*=\s*([\w-]+)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      const bytes = Buffer.from(star[2].trim().replace(/^"|"$/g, '').replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return /utf-?8/i.test(star[1]) ? bytes.toString('utf8') : bytes.toString('latin1');
    } catch {
      // fall back to the plain name
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header);
  if (!plain) return null;
  const value = (plain[1] ?? plain[2]).replace(/\\(.)/g, '$1').trim();
  // Many servers send UTF-8 bytes as Latin-1; take them back if they form valid UTF-8.
  const asBytes = Buffer.from(value, 'latin1');
  const utf8 = asBytes.toString('utf8');
  return /[\u0080-\u00ff]/.test(value) && !utf8.includes('\ufffd') ? utf8 : value;
}

/** The last part of a URL path, decoded, or null. */
export function nameFromUrl(input) {
  try {
    const url = new URL(input);
    const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
    let name = decodeURIComponent(last);
    if (!/\.pdf$/i.test(name)) {
      // Download routes often name the file in the query: ?file=book.pdf
      for (const value of url.searchParams.values()) if (/\.pdf$/i.test(value)) name = value.split(/[\\/]/).pop();
    }
    return name || null;
  } catch {
    return null;
  }
}

/** Gives each path a unique name inside its folder (case does not count, as on Windows): "name (2).pdf". */
export function createNamer() {
  const used = new Set();
  return (folder, fileName) => {
    const dot = fileName.toLowerCase().endsWith('.pdf') ? fileName.length - 4 : fileName.length;
    const [stem, ext] = [fileName.slice(0, dot), fileName.slice(dot)];
    let candidate = fileName;
    for (let n = 2; used.has(`${folder}/${candidate}`.toLowerCase()); n += 1) candidate = `${stem} (${n})${ext}`;
    used.add(`${folder}/${candidate}`.toLowerCase());
    return candidate;
  };
}
