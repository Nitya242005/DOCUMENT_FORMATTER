import { api } from '../api.js';
import { el, formatMB, plural } from '../utils/format.js';

const LIST_LENGTH = 10;

const pageList = (pages) => (pages.length > 12 ? `${pages.slice(0, 12).join(', ')}, …` : pages.join(', '));

function table(head, rows) {
  return el('table', { className: 'size-table' }, [
    el('thead', {}, el('tr', {}, head.map((text) => el('th', { scope: 'col', text })))),
    el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((text) => el('td', { text }))))),
  ]);
}

function qualityText(c) {
  if (c.status === 'not-needed') return c.met ? 'Not needed: nothing was compressed' : 'Nothing was compressed';
  const { check } = c;
  if (!check?.pages) return 'Nothing was changed';
  const parts = [c.status === 'checked'
    ? `Passed: ${plural(c.lossyPages.length, 'page')} with small changes, each checked at full resolution`
    : 'Passed: every pixel kept'];
  if (c.status !== 'checked' && check.peak > 0) parts.push('some JPEG pages are stored as their decoded pixels, which another PDF reader may round differently by one level of 255');
  parts.push(`${plural(check.pages, 'page')} read back from the PDF and compared`);
  if (check.unread.length) parts.push(`page ${pageList(check.unread)} is blank or could not be read here`);
  if (check.restored?.length) parts.push(`page ${pageList(check.restored)} was put back as it was`);
  return parts.join('; ');
}

/** What happened to one page, for the list of the largest pages. */
function pageResult(p) {
  if (p.refused) return `${p.method}. Refused: ${p.refused}`;
  if (p.lossless) return `${p.method} (no loss)`;
  return `${p.method} (checked: ${Math.round(p.check.detail * 1000) / 10}% of the detail, ${p.check.psnr} dB)`;
}

/** Title for the finished PDF: says at once whether it is below the limit. */
export function resultTitle(output) {
  const c = output.compression;
  return c && !c.met ? `Your PDF is ready, but it is not below ${formatMB(c.target)}` : '✓ Your PDF is ready';
}

const percent = (part) => `${(100 * part).toFixed(part < 0.1 ? 1 : 0)}%`;
const ABOUT = {
  original: 'As it was before any optimisation',
  lossless: 'The same pixels, stored in less space',
  checked: 'Small changes that passed the quality check; not lossless',
};

/** The versions of the PDF, each with its download. */
function versionList(c) {
  const cell = (...children) => el('td', {}, children);
  return el('table', { className: 'size-table size-versions' }, [
    el('caption', { text: 'Versions of this PDF' }),
    el('tbody', {}, c.versions.map((v) => el('tr', { 'data-version': v.id }, [
      cell(el('strong', { text: `${v.letter}. ${v.label}` }), el('span', { className: 'size-about', text: ABOUT[v.id] })),
      cell(`${formatMB(v.size)}${v.met ? '' : ', not below the limit'}`),
      cell(el('a', { href: v.downloadUrl, download: v.fileName, id: `download-${v.id}`, 'aria-label': `Download version ${v.letter}, ${v.label}`, text: 'Download' }), v.recommended ? el('span', { className: 'size-about', text: 'Recommended' }) : ''),
    ]))),
  ]);
}

/** Why the lossless version is not below the limit. */
function gapFacts(c) {
  const a = c.analysis;
  if (!a?.gap) return [];
  return [
    ['Without loss, too large by', `${formatMB(a.gap)} (${percent(a.needed)} of version B)`],
    ['Already compressed before', a.lossyShare > 0 ? `${percent(a.lossyShare)} of the image data came as JPEG` : 'No: the page images had not been compressed with loss'],
    ['More without loss?', a.realistic ? 'Only a very small amount is missing' : 'Not realistic: every page was tried with all suitable lossless methods'],
  ];
}

/** The size report of a finished PDF, or null. */
export function compressionReport(job) {
  const c = job.output?.compression;
  if (!c) return null;
  const saved = c.before > 0 ? 1 - c.final / c.before : 0;
  const facts = [
    ['Uploaded', formatMB(c.input)],
    ['Before compression', formatMB(c.before)],
    ...(c.analysis ? [['Lossless optimized', formatMB(c.lossless)]] : []),
    ['Final PDF', formatMB(c.final)],
    ['Reduced by', saved >= 0.001 ? `${(100 * saved).toFixed(1)}%` : 'Not reduced'],
    ...gapFacts(c),
    ['Pages', String(c.pageCount)],
    ['Resolution', c.resolution ? `${c.resolution.min === c.resolution.max ? c.resolution.min : `${c.resolution.min}–${c.resolution.max}`} dpi, unchanged` : 'Unchanged'],
    ['Method', c.methods.length ? c.methods.slice(0, 4).map((m) => `${m.method} (${plural(m.pages, 'page')})`).join('; ') + (c.methods.length > 4 ? '; …' : '') : 'None'],
    ['Quality check', qualityText(c)],
  ];
  const box = el('div', { className: 'size-report' }, [
    el('span', { className: `size-badge ${c.met ? 'is-met' : 'is-over'}`, text: c.met ? `✓ Below ${formatMB(c.target)}` : `Above ${formatMB(c.target)}` }),
    el('dl', {}, facts.flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })])),
  ]);
  if (c.versions.length > 1) box.append(versionList(c));
  if (c.note) box.append(el('p', { className: 'size-note', text: c.note }));
  if (!c.met) {
    box.append(el('p', { className: 'size-note', text: job.mode === 'adaptive'
      ? 'You can split the document into two parts, or use this PDF as it is. No page was removed, cropped or reduced in resolution.'
      : 'With "Adaptive enhancement" the paper becomes clean and even, which usually makes scanned text pages much smaller. You can also split the document into parts. No page was removed, cropped or reduced in resolution.' }));
  }
  if (c.attempts.length > 1) {
    box.append(el('details', c.met ? {} : { open: '' }, [
      el('summary', { text: 'Versions tried' }),
      table(['Compression', 'PDF size', 'Images'], c.attempts.map((a) => [
        a.label,
        `${a.estimated ? 'about ' : ''}${formatMB(a.size)}`,
        a.estimated ? 'Estimated from sample pages: not enough' : `${a.changed} smaller${a.refused ? `, ${a.refused} refused by the quality check` : ''}`,
      ])),
    ]));
  }
  if (c.status !== 'not-needed') {
    const list = el('details', { id: 'size-pages' }, [el('summary', { text: 'Pages that take most room' })]);
    list.addEventListener('toggle', async () => {
      if (!list.open || list.dataset.loaded) return;
      list.dataset.loaded = 'true';
      try {
        const { pages } = await api.getCompression(job.id);
        const largest = [...pages].sort((a, b) => b.after - a.after).slice(0, LIST_LENGTH);
        list.append(table(['Page', 'Image', 'Colours used', 'Before', 'Now', 'Share', 'Result'], largest.map((p) => [
          String(p.page), p.width ? `${p.width} × ${p.height}, ${p.dpi} dpi` : p.colour, p.used ? `${p.used.colour}${p.used.tones > 2 ? `, ${p.used.tones} tones` : ''}` : p.colour, formatMB(p.before), formatMB(p.after), percent(p.share), pageResult(p),
        ])));
      } catch (err) {
        list.append(el('p', { className: 'size-note', text: err.message }));
      }
    });
    box.append(list);
  }
  return box;
}
