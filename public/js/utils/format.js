/** Decimal units (1 MB = 1,000,000 bytes), the way the 50 MB limit is counted. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let value = bytes;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i += 1;
  }
  return `${i === 0 ? value : Number(value.toFixed(1))} ${units[i]}`;
}

/** Size of a PDF in decimal megabytes, as the 50 MB limit is counted (50,000,000 bytes). */
export function formatMB(bytes) {
  if (bytes < 100_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  // Rounded down, so that nothing below the limit looks as if it had reached it, and up above it.
  const tenths = bytes / 100_000;
  return `${(bytes < 50_000_000 ? Math.floor(tenths) : Math.ceil(tenths)) / 10} MB`;
}

export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** Natural sort: "page2" comes before "page10". */
export const naturalCompare = (a, b) => collator.compare(a, b);

/** What the finished PDF says about its watermark: one short sentence, or ''. */
export function watermarkNote(watermark) {
  if (!watermark) return 'Without watermark';
  const list = (pages) => (pages.length > 12 ? `${pages.slice(0, 12).join(', ')}, …` : pages.join(', '));
  const parts = [`Watermark on ${plural(watermark.placed + watermark.already.length, 'page')}`];
  if (watermark.missing.length) parts.push(`not on page ${list(watermark.missing)}, because there is no free space at the bottom`);
  if (watermark.unchecked.length) parts.push(`please look at page ${list(watermark.unchecked)}, which could not be read here`);
  return parts.join('; ');
}

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child != null) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
