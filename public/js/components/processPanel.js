import { formatMB, plural, el, watermarkNote } from '../utils/format.js';
import { compressionReport, resultTitle } from './compressionReport.js';

/** "Generate PDF" card: options, process button, progress and result. */
export function createProcessPanel({ store, refs }) {
  const { card, summary, enhancement, edgeCleaning, edgeField, noiseRemoval, noiseField, stampRemoval, stampField, watermark, pageSize, pageSizeField, pdfNote, pdfEnhanceNote, button, progress, progressLabel, progressPercent, progressBar, result } = refs;
  const adaptive = () => enhancement.value === 'adaptive';
  // Several PDFs: an estimate of the time only. The selected processing is never changed because
  // of the number of pages or the size of the files. Measured on this kind of scan: about 1.6 s a
  // page with full enhancement; size reduction only depends on the PDFs of 50 MB or more.
  const SECONDS_PER_PAGE = 1.6;
  const estimateNote = el('p', { className: 'estimate-note', id: 'series-estimate', role: 'status' });
  estimateNote.hidden = true;
  pdfEnhanceNote.after(estimateNote);
  const minutes = (s) => (s < 60 ? 'less than a minute' : `about ${s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.round(s / 60)} min`}`);
  const fullSeconds = () => store.totalPages * SECONDS_PER_PAGE;
  const sizeSeconds = () => {
    const big = store.readyItems.filter((i) => i.size >= 50_000_000).map((i) => i.size / 1e6);
    const small = store.readyItems.length - big.length;
    return Math.max(big.reduce((a, b) => a + b, 0) * 1.4 / 3, Math.max(0, ...big) * 1.8) + small * 1.5;
  };
  // Several PDFs: stop after the document being processed now.
  const stop = el('button', { type: 'button', className: 'btn btn-secondary', id: 'btn-stop-series', text: 'Stop' });
  stop.hidden = true;
  stop.addEventListener('click', () => {
    stop.disabled = true;
    store.stopSeries();
  });
  progress.append(stop);

  /** Several PDFs, each processed on its own: one line per document, and the ZIP of all. */
  function renderSeries(s) {
    const c = s.counts ?? { documents: 0, completed: 0, failed: 0, cancelled: 0 };
    result.hidden = false;
    const problems = c.failed > 0 || c.cancelled > 0 || s.status === 'failed';
    const runningNow = s.status === 'processing' || s.status === 'zipping';
    if (!runningNow) result.classList.add(s.status === 'failed' && !c.completed ? 'is-error' : problems ? 'is-warning' : 'is-success');
    if (s.status === 'failed' && !c.completed) result.setAttribute('role', 'alert');
    const title = s.status === 'processing' || s.status === 'zipping' ? `${c.completed + c.failed} of ${plural(c.documents, 'PDF')} done${c.failed ? ` (${c.failed} failed)` : ''}`
      : s.status === 'cancelled' ? `Stopped: ${c.completed} of ${plural(c.documents, 'PDF')} processed`
      : c.failed ? `${c.completed} of ${plural(c.documents, 'PDF')} processed, ${c.failed} failed`
        : s.status === 'failed' ? 'Processing failed' : `✓ ${plural(c.completed, 'PDF')} processed, each on its own`;
    const head = el('div', {}, [
      el('div', { className: 'result-title', text: title }),
      el('div', { className: 'result-meta', text: s.mode === 'adaptive'
        ? 'Each PDF was analysed and enhanced with the automatic choices and generated with the same settings. There is no page-by-page review when several PDFs are processed; to review the pages of one PDF, process it on its own.'
        : 'Each PDF was processed on its own with the same settings. PDFs already below 50 MB were not compressed.' }),
      s.error ? el('div', { className: 'result-meta', text: s.error.message }) : null,
    ]);
    const zip = s.zip;
    let zipPart = null;
    if (zip?.status === 'ready') {
      const link = el('a', { className: 'btn btn-success btn-lg', id: 'series-zip', href: zip.downloadUrl, download: zip.fileName, text: `Download all as ZIP (${formatMB(zip.size)})` });
      zipPart = el('div', {}, [link, el('div', { className: 'result-meta', text: `${zip.fileName}: the recommended version of every processed PDF, the original-quality version beside every PDF whose recommended version is not lossless, and report.csv.${c.failed ? ' PDFs that failed are not in it; report.csv says why.' : ''}` })]);
    } else if (zip?.status === 'failed') {
      zipPart = el('div', { className: 'result-meta', text: `No ZIP: ${zip.error}` });
    }
    const rows = (s.documents ?? []).map((d, i) => {
      const cells = [el('td', { text: `${i + 1}. ${d.name}` })];
      if (d.status === 'completed' && d.job?.output) {
        const o = d.job.output;
        const sum = d.summary;
        const versions = (o.compression?.versions ?? []).map((v) => el('a', { href: v.downloadUrl, download: v.fileName, text: `${v.letter}`, title: `Version ${v.letter}: ${v.label}${v.recommended ? ' (recommended)' : ''}`, 'aria-label': `${d.name}: download version ${v.letter}, ${v.label}` }));
        cells.push(
          el('td', { text: `✓ ${plural(o.pages, 'page')}${sum?.pagesFailed ? ` (${sum.pagesFailed} kept as they were)` : ''}` }),
          el('td', { text: `${sum?.versionText ?? ''}${sum?.belowLimit === false ? '; not below 50 MB' : ''}` }),
          el('td', { text: formatMB(o.size) }),
          el('td', {}, [el('a', { href: o.downloadUrl, download: o.fileName, text: 'PDF', 'aria-label': `Download ${o.fileName}` }), versions.length ? ' · versions ' : '', ...versions.flatMap((a, k) => (k ? [' ', a] : [a]))]),
        );
      } else {
        const text = { waiting: 'Waiting', processing: d.progress ? `${d.progress.percent}% · ${d.progress.message}` : 'Processing…', failed: `✗ ${d.error ?? 'Failed'}`, cancelled: 'Not processed (stopped)' }[d.status] ?? d.status;
        cells.push(el('td', { colSpan: 4, text }));
      }
      return el('tr', { 'data-status': d.status }, cells);
    });
    const table = rows.length ? el('table', { className: 'size-table series-table' }, [
      el('thead', {}, el('tr', {}, ['Document', 'Result', 'Version', 'Size', 'Download'].map((t) => el('th', { scope: 'col', text: t })))),
      el('tbody', {}, rows),
    ]) : null;
    result.replaceChildren(head, zipPart ?? '', table ?? '');
  }

  function renderResult(job) {
    result.className = 'result';
    result.removeAttribute('role');
    if (job?.kind === 'series') {
      // While it runs, every document shows its own progress below the overall bar.
      if (store.processing && !job.documents?.length) {
        result.hidden = true;
        result.replaceChildren();
      } else renderSeries(job);
      return;
    }
    // In adaptive mode a finished PDF is offered in the review card instead.
    const shown = job && !store.processing && (job.status === 'failed' || (job.status === 'completed' && job.mode !== 'adaptive'));
    if (!shown) {
      result.hidden = true;
      result.replaceChildren();
      return;
    }
    result.hidden = false;
    if (job.status === 'completed' && job.output) {
      result.classList.add(job.output.compression?.met === false ? 'is-warning' : 'is-success');
      const link = el('a', { className: 'btn btn-success btn-lg', href: job.output.downloadUrl, download: job.output.fileName }, [
        'Download PDF',
      ]);
      const meta = el('div', { className: 'result-meta', text: `${job.output.fileName} · ${plural(job.output.pages, 'page')} · ${formatMB(job.output.size)}` });
      link.addEventListener('click', () => {
        meta.textContent = `${job.output.fileName} · Download started. For privacy, the PDF is deleted from the server a few minutes after download.`;
      });
      result.replaceChildren(el('div', {}, [el('div', { className: 'result-title', text: resultTitle(job.output) }), meta, el('div', { className: 'result-meta', text: `${watermarkNote(job.output.watermark)}.` })]), link, compressionReport(job) ?? '');
    } else if (job.status === 'completed') {
      result.classList.add('is-error');
      result.replaceChildren(el('div', {}, [
        el('div', { className: 'result-title', text: 'The PDF is no longer available' }),
        el('div', { className: 'result-meta', text: 'It was removed from the server after download. Click "Process again" to generate it again.' }),
      ]));
    } else {
      result.classList.add('is-error');
      result.setAttribute('role', 'alert');
      result.replaceChildren(el('div', {}, [
        el('div', { className: 'result-title', text: 'Processing failed' }),
        el('div', { className: 'result-meta', text: job.error?.message || 'An unknown error occurred.' }),
      ]));
    }
  }

  function render() {
    const items = store.items;
    card.hidden = items.length === 0;
    const isPdf = store.inputKind === 'pdf';
    edgeField.hidden = !adaptive();
    noiseField.hidden = !adaptive();
    stampField.hidden = !adaptive();
    pageSizeField.hidden = isPdf;
    pdfNote.hidden = !isPdf || adaptive();
    pdfNote.textContent = watermark.checked
      ? 'The pages of the PDF are kept exactly as they are; only the watermark is added.'
      : 'The uploaded PDF is copied exactly as it is. Its pages are not changed.';
    if (isPdf && items.length === 1 && items[0].size >= 50_000_000) pdfNote.textContent += ' Because the file is not below 50 MB, its images are also stored in a smaller form, with a quality check.';
    if (isPdf && items.length > 1) {
      pdfNote.textContent = `${watermark.checked ? 'The pages of each PDF are kept exactly as they are; only the watermark is added.' : 'Each PDF is copied exactly as it is.'} Only PDFs that are not below 50 MB are reduced in size, with a quality check; the original quality is always kept.`;
    }
    pdfEnhanceNote.hidden = !isPdf || !adaptive();
    estimateNote.hidden = !store.isSeries || store.isUploading;
    if (!estimateNote.hidden) {
      estimateNote.textContent = adaptive()
        ? `Estimated time: ${minutes(fullSeconds())} for full enhancement of ${plural(store.totalPages, 'page')}.`
        : `Estimated time: ${minutes(sizeSeconds())} (size reduction only).`;
    }

    const uploading = store.isUploading;
    if (uploading) summary.textContent = 'Waiting for uploads to finish…';
    else if (store.isSeries) summary.textContent = `${plural(items.length, 'PDF')} · ${plural(store.totalPages, 'page')} · each PDF is processed on its own, several at a time, with the same settings${adaptive() ? ' (automatic choices, no page-by-page review)' : ''}; all results come in one ZIP`;
    else if (items.length) {
      const what = adaptive() ? 'analysed page by page' : isPdf ? 'PDF copy' : `${plural(items.length, 'image')} → one PDF`;
      summary.textContent = `${plural(store.totalPages, 'page')} ready · ${what}`;
    }

    const done = store.job && ['completed', 'review', 'done', 'cancelled'].includes(store.job.status);
    button.disabled = store.locked || uploading || store.readyItems.length === 0;
    if (store.processing) button.textContent = store.isSeries ? 'Processing…' : adaptive() ? 'Analysing…' : 'Processing…';
    else if (store.isSeries) button.textContent = done ? 'Process again' : `Process ${plural(items.length, 'PDF')}`;
    else if (adaptive()) button.textContent = done ? 'Analyse again' : 'Analyse & enhance';
    else button.textContent = done ? 'Process again' : 'Process document';
    pageSize.disabled = store.locked;
    enhancement.disabled = store.locked;
    edgeCleaning.disabled = store.locked;
    noiseRemoval.disabled = store.locked;
    stampRemoval.disabled = store.locked;
    watermark.disabled = store.locked;

    const job = store.job;
    progress.hidden = !store.processing;
    const running = store.processing && job?.kind === 'series';
    stop.hidden = !running;
    if (!running) stop.disabled = false;
    if (store.processing && job) {
      const percent = job.progress?.percent ?? 0;
      progress.classList.toggle('is-indeterminate', job.status === 'queued');
      const left = job.progress?.secondsLeft;
      const eta = Number.isFinite(left) && left > 0 ? ` · about ${left >= 3600 ? `${Math.floor(left / 3600)} h ${Math.round((left % 3600) / 60)} min` : left >= 60 ? `${Math.round(left / 60)} min` : 'less than a minute'} left` : '';
      progressLabel.textContent = `${job.progress?.message || job.progress?.stage || 'Processing…'}${eta}`;
      progressPercent.textContent = `${percent}%`;
      progressBar.style.width = `${percent}%`;
      progress.querySelector('[role="progressbar"]').setAttribute('aria-valuenow', String(percent));
    }
    renderResult(job);
  }

  button.addEventListener('click', () => {
    button.disabled = true; // immediate guard against double clicks
    store.process({ pageSize: pageSize.value, enhancement: enhancement.value, edgeCleaning: edgeCleaning.checked, noiseRemoval: noiseRemoval.checked, stampRemoval: stampRemoval.checked, watermark: watermark.checked });
  });
  // Page size only affects assembly: reviewed pages stay valid.
  pageSize.addEventListener('change', () => store.invalidateOutput());
  // So does the watermark.
  watermark.addEventListener('change', () => {
    store.invalidateOutput();
    render();
  });
  for (const control of [enhancement, edgeCleaning, noiseRemoval, stampRemoval]) {
    control.addEventListener('change', () => {
      store.invalidateJob();
      render();
    });
  }

  store.addEventListener('items', render);
  store.addEventListener('item', render);
  store.addEventListener('job', render);
  return { render };
}
