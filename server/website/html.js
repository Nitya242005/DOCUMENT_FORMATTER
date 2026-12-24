import { Parser } from 'htmlparser2';

/**
 * Read the links of a web page: anchors, image maps, frames, embedded documents, the next and
 * previous page, a refresh to another address, and PDF addresses written in scripts or data
 * attributes. Pages that build their links only by running JavaScript cannot be read this way.
 */

const LINK_ATTRIBUTES = { a: 'href', area: 'href', link: 'href', iframe: 'src', frame: 'src', embed: 'src', object: 'data' };
const DATA_ATTRIBUTES = ['data-href', 'data-url', 'data-src', 'data-file', 'data-pdf', 'data-download'];
// A PDF address inside quotes or brackets, as in scripts and inline handlers.
const PDF_IN_TEXT = /["'(=]\s*((?:https?:\/\/|\/|\.\.?\/)?[^\s"'()<>]*?\.pdf(?:[?#][^\s"'()<>]*)?)\s*["')]/gi;

/** Every PDF address found in a piece of text. */
export function pdfStringsIn(text) {
  const found = [];
  for (const match of String(text).matchAll(PDF_IN_TEXT)) {
    const value = match[1].replace(/\\\//g, '/');
    if (value.length <= 2048 && !/^(?:javascript|data|mailto):/i.test(value)) found.push(value);
  }
  return found;
}

/** { title, base, nofollow, refresh, links: [{ href, text, tag, rel, download, type, title }], pdfStrings } */
export function readPage(html) {
  const page = { title: '', base: null, nofollow: false, refresh: null, links: [], pdfStrings: [] };
  const open = []; // anchors whose text is being collected
  let inTitle = false;
  let inScript = false;
  let script = '';
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'title') inTitle = true;
      if (name === 'script') {
        inScript = true;
        script = '';
      }
      if (name === 'base' && attrs.href && !page.base) page.base = attrs.href;
      if (name === 'meta') {
        const key = (attrs.name ?? '').toLowerCase();
        if ((key === 'robots' || key === 'cict-document-formatter') && /nofollow|none/i.test(attrs.content ?? '')) page.nofollow = true;
        if ((attrs['http-equiv'] ?? '').toLowerCase() === 'refresh') {
          const target = /url\s*=\s*['"]?([^'";]+)/i.exec(attrs.content ?? '');
          if (target) page.refresh = target[1].trim();
        }
      }
      const attribute = LINK_ATTRIBUTES[name];
      if (attribute && attrs[attribute]) {
        const link = {
          href: attrs[attribute].trim(), text: '', tag: name, rel: (attrs.rel ?? '').toLowerCase(),
          download: 'download' in attrs ? attrs.download || true : false, type: (attrs.type ?? '').toLowerCase(), title: attrs.title ?? '',
        };
        page.links.push(link);
        if (name === 'a') open.push(link);
      }
      for (const key of DATA_ATTRIBUTES) {
        if (attrs[key] && /\.pdf\b|\/download|[?&](file|pdf|doc)=/i.test(attrs[key])) page.links.push({ href: attrs[key].trim(), text: '', tag: name, rel: '', download: false, type: '', title: '' });
      }
      if (attrs.onclick) page.pdfStrings.push(...pdfStringsIn(attrs.onclick));
      if (attrs.href && /^javascript:/i.test(attrs.href)) page.pdfStrings.push(...pdfStringsIn(attrs.href));
      if (name === 'img' && attrs.alt && open.length) open.at(-1).text += ` ${attrs.alt}`;
    },
    ontext(text) {
      if (inTitle) page.title += text;
      if (inScript) script += text;
      else if (open.length) open.at(-1).text += text;
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      if (name === 'script') {
        inScript = false;
        page.pdfStrings.push(...pdfStringsIn(script));
      }
      if (name === 'a') open.pop();
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  parser.write(html);
  parser.end();
  page.title = page.title.replace(/\s+/g, ' ').trim();
  for (const link of page.links) link.text = link.text.replace(/\s+/g, ' ').trim().slice(0, 300);
  return page;
}

/** The character set of a page: from its header, else from its <meta> tag, else UTF-8. */
export function decodeHtml(bytes, contentType = '') {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  const head = bytes.subarray(0, 4096).toString('latin1');
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  for (const label of [fromHeader, fromMeta, 'utf-8']) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // An unknown character set: try the next one.
    }
  }
  return bytes.toString('utf8');
}
