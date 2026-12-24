import { api } from '../api.js';
import { checkUrlShape } from '../utils/validation.js';
import { el, formatBytes, plural } from '../utils/format.js';

/**
 * Option B (Phase 8): bulk PDF download from a website.
 * Enter the address → discover PDFs → review and select → download → ZIP → download the ZIP.
 * The PDFs are downloaded as they are; this panel never sends them to the formatter.
 */

const $ = (id) => document.getElementById(id);
const size = (bytes) => (Number.isFinite(bytes) && bytes > 0 ? formatBytes(bytes) : '—');
const BUSY = ['discovering', 'downloading', 'zipping'];

const STATUS_TEXT = {
  ready: 'PDF', unverified: 'Not checked yet', duplicate: 'Duplicate link', 'not-pdf': 'Not a PDF', unreachable: 'Not reachable', blocked: 'Not allowed',
  internal: 'Only inside the publisher\'s network',
};

export function initUrlPanel({ form, input, submit, output }) {
  const discoverButton = $('url-discover');
  const steps = [...$('web-steps').children];
  const discovery = $('web-discovery');
  const results = $('web-results');
  const list = $('web-list').querySelector('tbody');
  const progress = $('web-progress');
  const finish = $('web-finish');
  const downloadButton = $('web-download');
  let session = null; // the last answer of the server
  let items = [];
  const selected = new Set();
  const rows = new Map();
  let timer = null;
  let validated = null;

  const notice = (type, title, detail) => el('div', { className: `notice notice-${type}`, role: type === 'error' ? 'alert' : 'status' }, [
    el('span', { className: 'notice-icon', 'aria-hidden': 'true', text: type === 'success' ? '✓' : type === 'info' ? 'i' : '!' }),
    el('div', {}, [el('div', { className: 'notice-title', text: title }), detail ? el('div', { text: detail }) : null]),
    el('span'),
  ]);
  const show = (...notices) => output.replaceChildren(...notices);

  function setStep(current, done = current - 1) {
    steps.forEach((li, i) => {
      li.classList.toggle('is-done', i + 1 <= done);
      li.classList.toggle('is-current', i + 1 === current);
      if (i + 1 === current) li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
  }

  async function validate() {
    const problem = checkUrlShape(input.value);
    if (problem) {
      input.setAttribute('aria-invalid', 'true');
      show(notice('error', problem));
      input.focus();
      return null;
    }
    const shape = await api.validateUrl(input.value);
    if (!shape.valid) {
      input.setAttribute('aria-invalid', 'true');
      show(notice('error', shape.message));
      return null;
    }
    input.value = shape.normalizedUrl;
    show(notice('success', `Valid address: ${shape.hostname}`), notice('info', 'Checking whether the website can be reached…'));
    const check = await api.checkWebsite(shape.normalizedUrl).catch((err) => ({ reachable: false, message: err.message }));
    const ok = check.reachable && check.allowed;
    show(notice('success', `Valid address: ${shape.hostname}`), notice(ok ? 'success' : 'warning', ok ? 'The website can be reached' : 'The website cannot be searched', check.message));
    validated = ok ? shape.normalizedUrl : null;
    setStep(ok ? 2 : 1);
    return ok ? shape.normalizedUrl : null;
  }

  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    validated = null;
    output.replaceChildren();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = 'Checking…';
    try {
      await validate();
    } catch (err) {
      show(notice('error', err.message));
    } finally {
      submit.disabled = false;
      submit.textContent = 'Validate URL';
    }
  });

  discoverButton.addEventListener('click', async () => {
    if (discoverButton.disabled) return;
    discoverButton.disabled = true;
    try {
      const url = validated && validated === input.value ? validated : await validate();
      if (!url) return;
      if (session) await api.deleteWebsiteSession(session.id).catch(() => {});
      reset();
      session = await api.startWebsiteSession(url);
      render(session);
      poll();
    } catch (err) {
      show(notice('error', err.message));
    } finally {
      discoverButton.disabled = Boolean(session && BUSY.includes(session.status));
    }
  });

  function reset() {
    clearTimeout(timer);
    session = null;
    items = [];
    selected.clear();
    rows.clear();
    list.replaceChildren();
    results.hidden = true;
    finish.hidden = true;
    progress.hidden = true;
  }

  async function poll() {
    clearTimeout(timer);
    if (!session) return;
    try {
      const next = await api.getWebsiteSession(session.id, session.rev);
      if (!session || next.id !== session.id) return;
      render(next);
    } catch (err) {
      show(notice('error', err.message));
      return;
    }
    if (BUSY.includes(session.status)) timer = setTimeout(poll, 600);
  }

  $('web-cancel').addEventListener('click', async () => {
    if (session) render(await api.cancelWebsiteSession(session.id).catch(() => session));
  });
  $('web-select-all').addEventListener('click', () => {
    for (const item of items) if (item.selectable) selected.add(item.id);
    renderSelection();
  });
  $('web-select-none').addEventListener('click', () => {
    for (const item of items) if (!item.download || !['done', 'duplicate'].includes(item.download.status)) selected.delete(item.id);
    renderSelection();
  });
  downloadButton.addEventListener('click', async () => {
    if (!session || !selected.size) return;
    downloadButton.disabled = true;
    try {
      render(await api.downloadWebsitePdfs(session.id, [...selected]));
      poll();
    } catch (err) {
      showMessage('error', err.message);
      downloadButton.disabled = false;
    }
  });

  function showMessage(type, title, detail) {
    $('web-messages').replaceChildren(notice(type, title, detail));
  }

  function renderSelection() {
    for (const [id, row] of rows) row.box.checked = selected.has(id);
    const chosen = items.filter((i) => selected.has(i.id));
    const known = chosen.reduce((sum, i) => sum + (i.size ?? 0), 0);
    $('web-selected').textContent = `${plural(chosen.length, 'PDF')} selected${known ? ` · at least ${formatBytes(known)}` : ''}`;
    downloadButton.disabled = !chosen.length || BUSY.includes(session?.status);
  }

  function stateOf(item) {
    const d = item.download;
    if (d) {
      if (d.status === 'done') return { text: `✓ Downloaded${d.pages ? ` · ${plural(d.pages, 'page')}` : ''}${d.warnings.length ? ` · ${d.warnings.join(' ')}` : ''}`, cls: 'is-done' };
      if (d.status === 'duplicate') return { text: 'Same file as another one: kept once', cls: 'is-off' };
      if (d.status === 'failed' || d.status === 'cancelled') return { text: `✗ ${d.error}`, cls: 'is-failed' };
      if (d.status === 'downloading') return { text: 'Downloading', cls: '', bar: true };
      return { text: d.error ? d.error : 'Waiting', cls: '' };
    }
    const via = item.linkedAs ? ' · linked to an internal server address, asked of the website itself' : '';
    if (!item.selectable) return { text: `${STATUS_TEXT[item.status] ?? item.status}${item.reason ? `: ${item.reason}` : ''}${via}`, cls: 'is-off' };
    return { text: `${item.status === 'unverified' ? item.reason : item.external ? 'PDF on another website' : 'PDF'}${via}`, cls: '' };
  }

  function buildRows() {
    rows.clear();
    list.replaceChildren(...items.map((item) => {
      const box = el('input', { type: 'checkbox', 'aria-label': `Select ${item.fileName ?? item.url}` });
      box.checked = selected.has(item.id);
      box.disabled = !item.selectable;
      box.addEventListener('change', () => {
        if (box.checked) selected.add(item.id);
        else selected.delete(item.id);
        renderSelection();
      });
      const state = el('span', { className: 'web-state' });
      const mini = el('div', { className: 'web-mini', hidden: '' }, el('span'));
      const sizeCell = el('td', { className: 'web-size', text: size(item.size) });
      const source = item.foundOnTitle || item.foundOn || '';
      const row = el('tr', { className: item.selectable ? '' : 'is-off', 'data-id': item.id }, [
        el('td', {}, box),
        el('td', {}, [
          el('span', { className: 'web-name', text: item.download?.zipName?.split('/').pop() ?? item.fileName ?? item.linkText ?? 'PDF' }),
          el('span', { className: 'web-source', text: item.url }),
          source ? el('span', { className: 'web-source', text: `Found on: ${source}` }) : null,
        ]),
        sizeCell,
        el('td', {}, [state, mini]),
      ]);
      rows.set(item.id, { row, box, state, mini, sizeCell });
      updateRow(item);
      return row;
    }));
  }

  function updateRow(item, active) {
    const r = rows.get(item.id);
    if (!r) return;
    const s = stateOf(item);
    r.state.className = `web-state ${s.cls}`;
    const total = active?.total ?? item.download?.total;
    const bytes = active?.bytes ?? item.download?.bytes ?? 0;
    r.state.textContent = s.bar && total ? `Downloading ${Math.floor((100 * bytes) / total)}%` : s.bar ? `Downloading ${formatBytes(bytes)}` : s.text;
    r.mini.hidden = !s.bar;
    if (s.bar) r.mini.firstChild.style.width = total ? `${Math.min(100, (100 * bytes) / total)}%` : '30%';
    r.sizeCell.textContent = size(item.download?.status === 'done' ? item.download.bytes : item.size ?? total);
  }

  function renderStats(s) {
    const c = s.counts;
    const facts = [
      ['Pages crawled', c.pagesCrawled ?? s.discovery.pagesCrawled],
      ['PDF links discovered', c.pdfLinks],
      ['Valid PDFs', c.valid],
      ['Duplicates', c.duplicates],
      ['Downloaded', c.downloaded],
      ['Failed', c.failed],
      ['Unavailable', c.unavailable ?? 0],
      ['Total downloaded', c.downloadedBytes ? formatBytes(c.downloadedBytes) : '—'],
      ['ZIP size', c.zipBytes ? formatBytes(c.zipBytes) : '—'],
    ];
    $('web-stats').replaceChildren(...facts.map(([name, value]) => el('div', { 'data-stat': name }, [el('dt', { text: name }), el('dd', { text: String(value) })])));
  }

  function render(next) {
    const changed = next.items !== null;
    session = next;
    if (changed) {
      items = next.items;
      for (const item of items) {
        if (item.download && ['done', 'duplicate', 'waiting', 'downloading'].includes(item.download.status)) selected.add(item.id);
        if (!item.selectable) selected.delete(item.id);
      }
    }
    const busy = BUSY.includes(next.status);
    discoverButton.disabled = busy;
    discovery.hidden = next.status !== 'discovering';
    if (next.status === 'discovering') {
      const d = next.discovery;
      const mode = d.scope === 'page' ? 'Specific Page Search: only this page and its related listing pages will be searched.'
        : d.scope === 'site' ? 'Entire Website Search: eligible pages across the website will be searched.' : '';
      $('web-discovery-label').textContent = d.phase === 'checking'
        ? `Checking the PDF links: ${d.checked} of ${d.pdfLinks}`
        : d.phase === 'starting the browser' ? 'Starting the browser…'
        : `${d.scope === 'page' ? 'Searching this page' : 'Searching the website'}: ${plural(d.pagesCrawled, 'page')} read, ${plural(d.pdfLinks, 'PDF link')} found${mode ? ` — ${mode}` : ''}`;
      setStep(2, 1);
      return;
    }
    if (next.status === 'failed' && !items.length) {
      show(notice('error', 'The website could not be searched', next.error?.message));
      setStep(1, 0);
      return;
    }
    if (next.status === 'cancelled' && !items.length) {
      show(notice('warning', 'The search was cancelled', 'Nothing was downloaded.'));
      setStep(1, 0);
      return;
    }
    results.hidden = false;
    if (changed || !rows.size) buildRows();
    else for (const a of next.progress?.active ?? []) updateRow(items.find((i) => i.id === a.id), a);
    renderStats(next);
    renderSelection();

    const notes = [];
    const home = (() => { try { return `${new URL(next.url).origin}/`; } catch { return 'its home page'; } })();
    const d = next.discovery;
    if (d.scope === 'page') notes.push(notice('info', 'Specific Page Search: only this page was searched', `Only this page and its related listing pages (its own next pages) were searched; links to other books, categories, menus and the rest of the website were not followed. To search the whole website, enter its home address (${home}).`));
    else if (d.scope === 'site') notes.push(notice('info', 'Entire Website Search: the whole website was searched', 'Eligible pages across the website were searched, within the limits. To get only the PDFs of one page, enter the address of that page.'));
    if (d.browser) notes.push(notice('info', `Pages were shown in a browser (${d.browser})`, `${plural(d.pagesRendered, 'page')} shown with their scripts run, as a visitor sees them, so links that scripts add or change and download buttons were found too.${d.renderFailed ? ` ${plural(d.renderFailed, 'page')} could not be shown and were read as sent.` : ''}`));
    else notes.push(notice('warning', 'No browser was available', 'Pages were read as sent by the website, without running their scripts. Links that pages add with JavaScript may be missing. Install Google Chrome or Microsoft Edge (or set WEBSITE_BROWSER) and search again.'));
    if (d.requestsBlocked) notes.push(notice('info', `${plural(d.requestsBlocked, 'request')} of the pages ${d.requestsBlocked === 1 ? 'was' : 'were'} not sent`, `They asked for addresses that are never contacted (this computer, private or internal networks). ${(d.blockedList ?? []).slice(0, 3).map((b) => b.url).join(' · ')}`));
    if (d.internalLinks) notes.push(notice('info', `${plural(d.internalLinks, 'PDF link')} ${d.internalLinks === 1 ? 'points' : 'point'} to an internal server address`, 'Such an address works only inside the publisher\'s own network and is never contacted. The same path was asked of the public website; a file it delivered is listed as a PDF, one it did not is marked "Only inside the publisher\'s network" with the website\'s answer and cannot be downloaded.'));
    if (!items.length) notes.push(notice('warning', d.scope === 'page' ? 'No PDF links were found on this page' : 'No PDF links were found on this website', d.browser ? 'Pages that need a login, or offer their files only through forms, cannot be searched.' : 'Pages that build their links only with JavaScript, or that need a login, cannot be searched.'));
    else if (next.discovery.stoppedBy) notes.push(notice('info', `The search stopped because ${next.discovery.stoppedBy}`, 'The PDFs found so far are listed. Start from a more specific page (a category or listing page) to find others.'));
    if (next.discovery.pageErrors) notes.push(notice('warning', `${plural(next.discovery.pageErrors, 'page')} could not be read`, next.discovery.errorList.slice(0, 3).map((e) => `${e.url}: ${e.message}`).join(' · ')));
    if (next.discovery.skippedByRobots) notes.push(notice('info', `${plural(next.discovery.skippedByRobots, 'page')} skipped because robots.txt does not allow them`));
    $('web-messages').replaceChildren(...notes);

    // Download and ZIP progress.
    const p = next.progress;
    progress.hidden = !(next.status === 'downloading' || next.status === 'zipping');
    if (next.status === 'downloading' && p) {
      const percent = p.files ? Math.floor((100 * p.finished) / p.files) : 0;
      $('web-progress-label').textContent = `Downloading PDFs: ${p.finished} of ${p.files} finished${p.active.length ? ` · ${p.active.length} in progress (${formatBytes(p.bytesNow)})` : ''}`;
      setProgress(percent);
      setStep(5, 4);
    } else if (next.status === 'zipping') {
      const z = next.zip;
      const percent = z?.total ? Math.floor((100 * z.written) / z.total) : 0;
      $('web-progress-label').textContent = z?.status === 'checking' ? 'Checking the ZIP: every file is compared with the download' : `Generating the ZIP: ${formatBytes(z?.written ?? 0)} of ${formatBytes(z?.total ?? 0)}`;
      setProgress(z?.status === 'checking' ? 100 : percent);
      setStep(6, 5);
    } else if (!next.zip) setStep(items.some((i) => i.selectable) ? 4 : 3, 3);
    renderFinish(next);
  }

  function setProgress(percent) {
    $('web-progress-percent').textContent = `${percent}%`;
    $('web-progress-bar').style.width = `${percent}%`;
    progress.querySelector('[role="progressbar"]').setAttribute('aria-valuenow', String(percent));
  }

  function renderFinish(s) {
    const failed = s.counts.failed;
    if (!s.zip || BUSY.includes(s.status)) {
      finish.hidden = true;
      return;
    }
    finish.hidden = false;
    const retry = failed ? el('button', { type: 'button', className: 'btn btn-secondary', id: 'web-retry', text: `Retry ${plural(failed, 'failed download')}` }) : null;
    retry?.addEventListener('click', async () => {
      retry.disabled = true;
      try {
        render(await api.retryWebsiteDownloads(s.id));
        poll();
      } catch (err) {
        showMessage('error', err.message);
      }
    });
    if (s.zip.status === 'ready') {
      finish.className = `result ${failed ? 'is-warning' : 'is-success'}`;
      const link = el('a', { className: 'btn btn-success btn-lg', id: 'web-zip', href: s.zip.downloadUrl, download: s.zip.fileName, text: `Download ZIP (${formatBytes(s.zip.size)})` });
      finish.replaceChildren(el('div', {}, [
        el('div', { className: 'result-title', text: `✓ ZIP ready: ${plural(s.zip.files, 'PDF')}` }),
        el('div', { className: 'result-meta', text: `${s.zip.fileName} · every file was checked against its download · a manifest (manifest.csv) lists every link with its source and status` }),
        failed ? el('div', { className: 'result-meta', text: `${plural(failed, 'download')} failed and ${failed === 1 ? 'is' : 'are'} not in the ZIP.` }) : null,
      ]), el('div', { className: 'web-finish-actions' }, [retry, link]));
      setStep(7, 7);
    } else {
      finish.className = 'result is-error';
      finish.replaceChildren(el('div', {}, [el('div', { className: 'result-title', text: 'No ZIP was created' }), el('div', { className: 'result-meta', text: s.zip.error ?? '' })]), retry ?? '');
      setStep(5, 4);
    }
  }

  // A new search on the same page replaces the old one; leaving the page lets the server clean up after the idle time.
  setStep(1, 0);
}
