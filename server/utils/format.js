export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let value = bytes;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i === 0 ? value : Number(value.toFixed(1))} ${units[i]}`;
}

/** Strip path components and characters that are unsafe in file names / headers. */
export function sanitizeFileName(name, fallback = 'document') {
  const base = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim();
  return base || fallback;
}

/** Build a Content-Disposition header that works for non-ASCII (e.g. Tamil) names. */
export function contentDisposition(fileName) {
  const safe = sanitizeFileName(fileName, 'document.pdf');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}
