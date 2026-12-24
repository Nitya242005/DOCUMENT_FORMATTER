import { api } from '../api.js';
import { el, formatMB, plural, watermarkNote } from '../utils/format.js';
import { compressionReport, resultTitle } from './compressionReport.js';

/**
 * "Compare and review" card for adaptive mode: original vs processed for every
 * page, side by side or one at a time, at Fit / 50% / 100% / 200%; the
 * strategy and quality figures of each page; a per-page strategy override;
 * the edge cleaning of each page (detected regions, what was done, what was
 * kept, jump buttons for every edge and corner, and a switch per page);
 * the noise removal of each page (method and reason, detected marks, stepping
 * through the removed ones, and a switch per page);
 * the stamps of each page (confidence and reason, approve or reject a removal,
 * restore the region, stepping through all stamps, and a switch per page);
 * the final PDF page with its watermark (position, zoom, on or off);
 * and "Generate PDF" with its download.
 */

const STRATEGY_TONE = {
  minimal: 'tone-minimal',
  grayscale: 'tone-grayscale',
  faded: 'tone-faded',
  aged: 'tone-aged',
  illumination: 'tone-illumination',
  exposure: 'tone-exposure',
  original: 'tone-original',
};

const toneOf = (page) => {
  if (page.error) return 'tone-error';
  if (page.strategy?.fallback) return 'tone-conservative';
  return STRATEGY_TONE[page.strategy?.id] ?? 'tone-original';
};

const pct = (v, digits = 0) => (v == null ? '–' : `${(v * 100).toFixed(digits)}%`);
const signedPct = (v) => (v == null ? '–' : `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v * 100).toFixed(1)}%`);
const num = (v, digits = 2) => (v == null ? '–' : Number(v).toFixed(digits));

function changeText(before, after) {
  if (before == null || after == null) return '';
  if (before <= 0) return '';
  const change = (after - before) / before;
  if (Math.abs(change) < 0.005) return 'unchanged';
  return `${change > 0 ? '+' : '−'}${Math.abs(change * 100).toFixed(0)}%`;
}

function outputKind(page) {
  if (page.error || page.strategy?.id === 'original') return 'Original page (unchanged)';
  return page.strategy?.bw ? 'Black & white' : 'Grayscale';
}

export function createReviewPanel({ store, card, pageSize, watermark }) {
  const $ = (id) => card.querySelector(`#${id}`);
  const summary = $('review-summary');
  const strategySummary = $('strategy-summary');
  const prev = $('page-prev');
  const next = $('page-next');
  const pageNumber = $('page-number');
  const pageTotal = $('page-total');
  const viewer = $('viewer');
  const viewerBusy = $('viewer-busy');
  const details = $('page-details');
  const strip = $('thumb-strip');
  const buildButton = $('btn-build');
  const buildNote = $('build-note');
  const compressedButton = $('compare-mode').querySelector('[data-compare="compressed"]');
  const buildProgress = $('build-progress');
  const buildResult = $('build-result');
  const panes = {
    before: viewer.querySelector('[data-pane="before"]'),
    after: viewer.querySelector('[data-pane="after"]'),
  };
  for (const pane of Object.values(panes)) {
    pane.scroller = pane.querySelector('.pane-scroll');
    pane.img = pane.querySelector('img');
    pane.img.addEventListener('load', () => pane.classList.remove('is-loading'));
    pane.img.addEventListener('error', () => pane.classList.remove('is-loading'));
  }
  const paneStrategy = viewer.querySelector('.pane-strategy');
  const overlay = $('region-overlay');
  const showRegions = $('show-regions');
  const legend = $('region-legend');
  const afterCaption = $('after-caption');
  const showNoise = $('show-noise');
  const noiseLegend = $('noise-legend');
  const noiseOverlays = Object.values(panes).map((pane) => ({ img: pane.img, layer: pane.querySelector('.noise-overlay') }));
  const noisePosition = $('noise-position');
  let noiseIndex = -1; // the removed mark being inspected
  const showStamps = $('show-stamps');
  const stampLegend = $('stamp-legend');
  const stampOverlays = Object.values(panes).map((pane) => ({ img: pane.img, layer: pane.querySelector('.stamp-overlay') }));
  const stampPosition = $('stamp-position');
  let stampId = null; // the stamp being inspected on the current page

  const reviewWatermark = $('review-watermark');
  const showWatermark = $('show-watermark');
  const watermarkPosition = $('watermark-position');
  const watermarkInspect = $('watermark-inspect');
  const watermarkOverlay = viewer.querySelector('.watermark-overlay');
  const watermarkBox = $('watermark-box');
  let plan = null; // where the watermark goes on every page, from the server
  let planRequest = 0;

  let current = 0;
  let view = 'split';
  let zoom = 'fit';
  let compare = 'final'; // right-hand side: the final page, after edge cleaning only, before noise removal, before stamp removal, or the final PDF page
  let shownJobId = null;
  let thumbs = [];

  // ---------- viewer ----------
  const imageVariant = (side) => {
    if (side === 'before') return zoom === 'fit' ? 'before' : 'original';
    if (compare === 'cleaned') return zoom === 'fit' ? 'cleaned' : 'cleaned-full';
    if (compare === 'enhanced') return zoom === 'fit' ? 'enhanced' : 'enhanced-full';
    if (compare === 'stamped') return zoom === 'fit' ? 'stamped' : 'stamped-full';
    return zoom === 'fit' ? 'after' : 'processed';
  };

  const planOf = (page) => plan?.[page.index] ?? null;
  /** The PDF page can only be shown once its plan is known, and not for a page that could not be processed. */
  /** The page of the finished PDF beside the same page before compression. */
  const showsCompressed = (page) => compare === 'compressed' && Boolean(store.job?.output && planOf(page)?.frame);
  const showsPage = (page) => showsCompressed(page) || (compare === 'page' && Boolean(planOf(page)?.frame));

  function sizeImage(img, page, side) {
    // Both sides (and the overlay) get the same on-screen size, so the same scroll position shows the same spot.
    // The PDF page may have margins around the image; the letters keep the same size.
    const { width, height } = side === 'after' && showsPage(page) ? planOf(page).frame : page;
    img.style.width = zoom === 'fit' ? '' : `${Math.round(width * Number(zoom))}px`;
    img.style.height = zoom === 'fit' ? '' : `${Math.round(height * Number(zoom))}px`;
  }

  function renderOverlay(page) {
    const on = showRegions.checked && page.hasRegions;
    overlay.hidden = !on;
    legend.hidden = !showRegions.checked;
    if (!on) {
      overlay.style.backgroundImage = '';
      return;
    }
    overlay.style.backgroundImage = `url("${api.pageImageUrl(store.job.id, page, 'regions')}")`;
    fitOverlay();
  }

  /** Lay the overlay exactly over the original page image, at any zoom. */
  function fitOverlay() {
    const { img } = panes.before;
    overlay.style.width = `${img.offsetWidth}px`;
    overlay.style.height = `${img.offsetHeight}px`;
  }
  panes.before.img.addEventListener('load', fitOverlay);
  window.addEventListener('resize', fitOverlay);

  function renderNoise(page) {
    const on = showNoise.checked && page.hasNoiseRegions;
    noiseLegend.hidden = !showNoise.checked;
    for (const { layer } of noiseOverlays) {
      layer.hidden = !on;
      layer.style.backgroundImage = on ? `url("${api.pageImageUrl(store.job.id, page, 'noise-regions')}")` : '';
    }
    if (on) fitNoise();
    const total = page.noise?.removed?.length ?? 0;
    $('noise-prev').disabled = !total;
    $('noise-next').disabled = !total;
    if (noiseIndex >= total) noiseIndex = -1;
    noisePosition.textContent = !total ? 'No removed marks' : noiseIndex < 0 ? `Removed marks (${total})` : `Removed mark ${noiseIndex + 1} of ${total}`;
  }

  function fitNoise() {
    for (const { img, layer } of noiseOverlays) {
      layer.style.width = `${img.offsetWidth}px`;
      layer.style.height = `${img.offsetHeight}px`;
    }
  }
  for (const { img } of noiseOverlays) img.addEventListener('load', fitNoise);
  window.addEventListener('resize', fitNoise);

  /** Every detected stamp of the document, in page order. */
  const allStamps = () => store.pages.flatMap((page) => (page.stamps?.detections ?? []).map((d) => ({ page: page.index, id: d.id, bbox: d.bbox })));

  function renderStamps(page) {
    const on = showStamps.checked && page.hasStampRegions;
    stampLegend.hidden = !on;
    for (const { layer } of stampOverlays) {
      layer.hidden = !on;
      layer.style.backgroundImage = on ? `url("${api.pageImageUrl(store.job.id, page, 'stamp-regions')}")` : '';
    }
    if (on) fitStamps();
    const list = allStamps();
    const at = list.findIndex((d) => d.page === current && d.id === stampId);
    $('stamp-prev').disabled = !list.length;
    $('stamp-next').disabled = !list.length;
    stampPosition.textContent = !list.length ? 'No stamps found' : at < 0 ? `Stamps (${list.length})` : `Stamp ${at + 1} of ${list.length} · page ${current + 1}`;
  }

  function fitStamps() {
    for (const { img, layer } of stampOverlays) {
      layer.style.width = `${img.offsetWidth}px`;
      layer.style.height = `${img.offsetHeight}px`;
    }
  }
  for (const { img } of stampOverlays) img.addEventListener('load', fitStamps);
  window.addEventListener('resize', fitStamps);

  // ---------- watermark ----------
  function renderWatermark(page) {
    const p = planOf(page);
    const on = watermark.checked;
    reviewWatermark.checked = on;
    reviewWatermark.disabled = store.locked;
    watermarkInspect.disabled = !on || !p?.box;
    watermarkPosition.textContent = !on ? 'The PDF gets no watermark' : !p ? 'Watermark' : {
      usual: 'Usual place', common: 'Place used in this document', moved: 'Moved on this page', none: 'No free space on this page',
      already: 'Already on this page', anyway: 'Placed over the page', later: 'Placed when the PDF is generated',
    }[p.status];
    const mark = on && showWatermark.checked && showsPage(page) && Boolean(p.box);
    watermarkOverlay.hidden = !mark;
    if (!mark) return;
    for (const [key, name] of [['left', 'x'], ['top', 'y'], ['width', 'width'], ['height', 'height']]) watermarkBox.style[key] = `${p.box[name] * 100}%`;
    fitWatermark();
  }

  function fitWatermark() {
    const { img } = panes.after;
    watermarkOverlay.style.width = `${img.offsetWidth}px`;
    watermarkOverlay.style.height = `${img.offsetHeight}px`;
  }
  panes.after.img.addEventListener('load', fitWatermark);
  window.addEventListener('resize', fitWatermark);

  /** Ask the server where the watermark goes. One page can change the place of the others, so always for all. */
  async function loadPlan() {
    planRequest += 1;
    const request = planRequest;
    if (!store.inReview || !store.job?.id) return;
    try {
      const { pages } = await api.getWatermark(store.job.id, pageSize.value);
      if (request !== planRequest) return;
      plan = pages;
    } catch {
      if (request !== planRequest) return;
      plan = null; // the preview is missing then; the PDF is not affected
    }
    if (card.hidden || !store.pages[current]) return;
    renderPage();
    renderSummary();
  }

  function setCompare(value) {
    compare = value;
    setSegment($('compare-mode'), 'compare', compare);
  }

  reviewWatermark.addEventListener('change', () => {
    watermark.checked = reviewWatermark.checked;
    watermark.dispatchEvent(new Event('change'));
  });
  watermark.addEventListener('change', () => {
    if (card.hidden || !store.pages[current]) return;
    renderPage();
    renderSummary();
  });
  showWatermark.addEventListener('change', () => {
    if (showWatermark.checked && compare !== 'page') setCompare('page');
    if (store.pages[current]) renderViewer(store.pages[current]);
  });
  watermarkInspect.addEventListener('click', () => {
    const page = store.pages[current];
    const box = page && planOf(page)?.box;
    if (!box) return;
    setCompare('page');
    if (view === 'before') {
      view = 'split';
      setSegment($('view-mode'), 'view', view);
    }
    zoom = '2';
    setSegment($('zoom-mode'), 'zoom', zoom);
    renderViewer(page);
    restoreCentre({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  });
  pageSize.addEventListener('change', loadPlan);

  function setImage(pane, page, side) {
    const { img } = pane;
    if (!page.hasPreview) {
      img.removeAttribute('src');
      img.hidden = true;
      pane.classList.remove('is-loading');
      pane.dataset.empty = side === 'before' ? 'No preview is available for this page.' : 'This page could not be processed. The original page will be used unchanged.';
      return;
    }
    img.hidden = false;
    delete pane.dataset.empty;
    const src = side === 'after' && showsCompressed(page)
      ? api.compressedPageUrl(store.job.id, page, { full: zoom !== 'fit', key: store.job.finishedAt })
      : showsCompressed(page) || (side === 'after' && showsPage(page))
      ? api.finalPageUrl(store.job.id, page, { pageSize: pageSize.value, watermark: watermark.checked, full: zoom !== 'fit', key: watermark.checked ? planOf(page).key : 'plain' })
      : api.pageImageUrl(store.job.id, page, imageVariant(side));
    if (img.getAttribute('src') !== src) {
      pane.classList.add('is-loading');
      img.src = src;
    }
    sizeImage(img, page, side);
  }

  function renderViewer(page) {
    const centre = scrollCentre();
    viewer.dataset.view = view;
    viewer.dataset.zoom = zoom;
    setImage(panes.before, page, 'before');
    setImage(panes.after, page, 'after');
    renderOverlay(page);
    renderNoise(page);
    renderStamps(page);
    // Marks are positions on the page image, which has margins around it on the PDF page.
    for (const { layer } of [noiseOverlays[1], stampOverlays[1]]) if (showsPage(page)) layer.hidden = true;
    renderWatermark(page);
    afterCaption.textContent = { cleaned: 'Edge cleaning only', enhanced: 'Before noise removal', stamped: 'Before stamp removal', page: 'Final PDF page', compressed: showsCompressed(page) ? 'After compression' : null }[compare] ?? 'Processed';
    panes.before.querySelector('figcaption').textContent = showsCompressed(page) ? 'Before compression' : 'Original';
    paneStrategy.textContent = compare === 'cleaned'
      ? (page.hasCleaned ? '· before enhancement' : '· nothing was changed')
      : compare === 'enhanced' ? (page.hasEnhanced ? '· enhanced page' : '· same as the final page')
      : compare === 'stamped' ? (page.hasStamped ? '· enhanced page' : '· same as the final page')
      : showsCompressed(page) ? '· read back from the finished PDF'
      : showsPage(page) ? `· ${planOf(page).pageMm.join(' × ')} mm${!watermark.checked ? ' · without watermark' : planOf(page).box || planOf(page).status === 'already' ? ' · with watermark' : ' · no free space for the watermark'}`
      : page.strategy ? `· ${page.strategy.label}` : '';
    viewerBusy.hidden = !page.busy;
    if (centre) restoreCentre(centre);
    // Warm the cache for the neighbours, so paging feels instant.
    for (const i of [current - 1, current + 1]) {
      const p = store.pages[i];
      if (p?.hasPreview && zoom === 'fit') {
        new Image().src = api.pageImageUrl(store.job.id, p, 'before');
        new Image().src = api.pageImageUrl(store.job.id, p, 'after');
      }
    }
  }

  const visibleScroller = () => (view === 'after' ? panes.after.scroller : panes.before.scroller);

  function scrollCentre() {
    const s = visibleScroller();
    if (!s.scrollWidth || zoom === 'fit') return null;
    return {
      x: (s.scrollLeft + s.clientWidth / 2) / s.scrollWidth,
      y: (s.scrollTop + s.clientHeight / 2) / s.scrollHeight,
    };
  }

  function restoreCentre({ x, y }) {
    requestAnimationFrame(() => {
      for (const pane of Object.values(panes)) {
        const s = pane.scroller;
        s.scrollLeft = x * s.scrollWidth - s.clientWidth / 2;
        s.scrollTop = y * s.scrollHeight - s.clientHeight / 2;
      }
    });
  }

  // Keep both sides on the same spot.
  let syncing = false;
  for (const [side, pane] of Object.entries(panes)) {
    const other = side === 'before' ? panes.after : panes.before;
    pane.scroller.addEventListener('scroll', () => {
      if (syncing) return;
      syncing = true;
      const s = pane.scroller;
      const fx = s.scrollWidth > s.clientWidth ? s.scrollLeft / (s.scrollWidth - s.clientWidth) : 0;
      const fy = s.scrollHeight > s.clientHeight ? s.scrollTop / (s.scrollHeight - s.clientHeight) : 0;
      other.scroller.scrollLeft = fx * (other.scroller.scrollWidth - other.scroller.clientWidth);
      other.scroller.scrollTop = fy * (other.scroller.scrollHeight - other.scroller.clientHeight);
      requestAnimationFrame(() => { syncing = false; });
    }, { passive: true });

    // Drag to pan when zoomed in.
    let drag = null;
    pane.scroller.addEventListener('pointerdown', (e) => {
      if (zoom === 'fit' || e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, left: pane.scroller.scrollLeft, top: pane.scroller.scrollTop };
      pane.scroller.setPointerCapture(e.pointerId);
      pane.scroller.classList.add('is-dragging');
      e.preventDefault();
    });
    pane.scroller.addEventListener('pointermove', (e) => {
      if (!drag) return;
      pane.scroller.scrollLeft = drag.left - (e.clientX - drag.x);
      pane.scroller.scrollTop = drag.top - (e.clientY - drag.y);
    });
    const endDrag = () => {
      drag = null;
      pane.scroller.classList.remove('is-dragging');
    };
    pane.scroller.addEventListener('pointerup', endDrag);
    pane.scroller.addEventListener('pointercancel', endDrag);
  }

  function setSegment(group, attr, value) {
    for (const b of group.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset[attr] === value));
  }

  $('view-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    view = b.dataset.view;
    setSegment($('view-mode'), 'view', view);
    const page = store.pages[current];
    if (page) renderViewer(page);
  });

  $('zoom-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-zoom]');
    if (!b) return;
    zoom = b.dataset.zoom;
    setSegment($('zoom-mode'), 'zoom', zoom);
    const page = store.pages[current];
    if (page) renderViewer(page);
  });

  $('compare-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-compare]');
    if (!b) return;
    compare = b.dataset.compare;
    setSegment($('compare-mode'), 'compare', compare);
    const page = store.pages[current];
    if (page) renderViewer(page);
  });

  showRegions.addEventListener('change', () => {
    const page = store.pages[current];
    if (page) renderOverlay(page);
  });

  showNoise.addEventListener('change', () => {
    const page = store.pages[current];
    if (page) renderNoise(page);
  });

  // Step through the removed marks at 200%.
  function inspectNoise(step) {
    const page = store.pages[current];
    const marks = page?.noise?.removed;
    if (!marks?.length) return;
    noiseIndex = noiseIndex < 0 ? (step > 0 ? 0 : marks.length - 1) : (noiseIndex + step + marks.length) % marks.length;
    zoom = '2';
    setSegment($('zoom-mode'), 'zoom', zoom);
    renderViewer(page);
    const [x0, y0, x1, y1] = marks[noiseIndex].bbox;
    restoreCentre({ x: (x0 + x1) / 2 / page.width, y: (y0 + y1) / 2 / page.height });
  }
  $('noise-prev').addEventListener('click', () => inspectNoise(-1));
  $('noise-next').addEventListener('click', () => inspectNoise(1));

  showStamps.addEventListener('change', () => {
    const page = store.pages[current];
    if (page) renderStamps(page);
  });

  /** Bring one stamp of the current page into view, at 100% or more. */
  function showStamp(id) {
    const page = store.pages[current];
    const stamp = page?.stamps?.detections.find((d) => d.id === id);
    if (!stamp) return;
    stampId = id;
    if (zoom === 'fit' || zoom === '0.5') {
      zoom = '1';
      setSegment($('zoom-mode'), 'zoom', zoom);
    }
    renderPage();
    const [x0, y0, x1, y1] = stamp.bbox;
    restoreCentre({ x: (x0 + x1) / 2 / page.width, y: (y0 + y1) / 2 / page.height });
  }

  // Step through the stamps of the whole document.
  function inspectStamp(step) {
    const list = allStamps();
    if (!list.length) return;
    let at = list.findIndex((d) => d.page === current && d.id === stampId);
    if (at >= 0) at = (at + step + list.length) % list.length;
    else if (step > 0) at = Math.max(0, list.findIndex((d) => d.page >= current));
    else at = list.findLastIndex((d) => d.page <= current) >= 0 ? list.findLastIndex((d) => d.page <= current) : list.length - 1;
    go(list[at].page);
    showStamp(list[at].id);
  }
  $('stamp-prev').addEventListener('click', () => inspectStamp(-1));
  $('stamp-next').addEventListener('click', () => inspectStamp(1));

  // Jump to an edge or a corner at full resolution.
  $('edge-jump').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-jump]');
    const page = store.pages[current];
    if (!b || !page) return;
    const [x, y] = b.dataset.jump.split(',').map(Number);
    if (zoom === 'fit' || zoom === '0.5') {
      zoom = '1';
      setSegment($('zoom-mode'), 'zoom', zoom);
      renderViewer(page);
    }
    restoreCentre({ x, y });
  });

  // ---------- navigation ----------
  function go(index) {
    const n = store.pages.length;
    if (!n) return;
    const target = Math.max(0, Math.min(n - 1, index));
    if (target === current && pageNumber.value === String(current + 1)) return;
    current = target;
    noiseIndex = -1;
    stampId = null;
    renderPage();
    thumbs[current]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  prev.addEventListener('click', () => go(current - 1));
  next.addEventListener('click', () => go(current + 1));
  pageNumber.addEventListener('change', () => go(Number(pageNumber.value) - 1));
  card.addEventListener('keydown', (e) => {
    if (e.target.closest('input, select, textarea, .pane-scroll')) return;
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { go(current - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { go(current + 1); e.preventDefault(); }
  });
  strip.addEventListener('click', (e) => {
    const b = e.target.closest('[data-index]');
    if (b) go(Number(b.dataset.index));
  });

  // ---------- thumbnails ----------
  function thumbContent(button, page) {
    button.className = `thumb ${toneOf(page)}`;
    button.title = `${page.label}\n${page.strategy?.label ?? ''}`;
    const img = page.hasPreview
      ? el('img', { alt: '', loading: 'lazy', decoding: 'async', src: api.pageImageUrl(store.job.id, page, 'thumb') })
      : el('span', { className: 'thumb-missing', text: '!' });
    button.replaceChildren(...[
      img,
      el('span', { className: 'thumb-number', text: String(page.index + 1) }),
      page.stamps?.reviewCount ? el('span', { className: 'thumb-flag', title: 'A possible stamp needs your decision', text: '?' }) : null,
      el('span', { className: 'thumb-chip', text: page.busy ? '…' : (page.strategy?.label ?? '').replace(/ \(.*\)$/, '') }),
    ].filter(Boolean));
  }

  function buildStrip() {
    thumbs = store.pages.map((page) => {
      const b = el('button', { type: 'button', role: 'option', 'data-index': String(page.index) });
      thumbContent(b, page);
      return b;
    });
    strip.replaceChildren(...thumbs);
  }

  // ---------- details ----------
  function row(label, value, note) {
    return el('tr', {}, [el('th', { scope: 'row', text: label }), el('td', {}, [value, note ? el('span', { className: 'cell-note', text: ` ${note}` }) : null])]);
  }

  function qualityTable(q) {
    if (!q) return el('p', { className: 'muted small', text: 'No quality figures: this page is used exactly as uploaded.' });
    return el('table', { className: 'metrics' }, [
      el('caption', { text: 'Quality checks (original → processed)' }),
      row('Readability', `${num(q.readabilityBefore)} → ${num(q.readabilityAfter)}`, changeText(q.readabilityBefore, q.readabilityAfter)),
      row('Text / paper contrast', `${num(q.contrastBefore)} → ${num(q.contrastAfter)}`, changeText(q.contrastBefore, q.contrastAfter)),
      row('Text strokes kept', pct(q.textPreserved, 1)),
      row('Stroke thickness', signedPct(q.strokeWeightChange), '(0% = neither thinner nor bolder)'),
      row('New specks', pct(q.artefacts, 1)),
      row('Faint marks kept', q.faintDetailKept == null ? '–' : pct(q.faintDetailKept, 0)),
    ]);
  }

  function metricsTable(page) {
    const m = page.metrics;
    if (!m) return null;
    const dpi = page.density ? ` · ${Math.round(page.density)} dpi` : '';
    return el('table', { className: 'metrics' }, [
      el('caption', { text: page.hasCleaned ? 'Measurements of the page (after edge cleaning)' : 'Measurements of the original' }),
      row('Resolution', `${page.width} × ${page.height} px${dpi}`, page.limited ? '(reduced for processing)' : ''),
      row('Paper brightness', `${m.paperLevel} / 255`),
      row('Ink contrast', pct(m.inkContrast), `(faintest text ${pct(m.faintestInkContrast)})`),
      row('Lighting variation', pct(m.unevenness)),
      row('Noise', `${num(m.noise, 1)} grey levels`),
      row('Stroke width', m.strokeWidth ? `${num(m.strokeWidth, 1)} px` : '–'),
      row('Paper tint', m.paperYellowness >= 10 ? `yellowish (${num(m.paperYellowness, 0)})` : `neutral (${num(m.paperYellowness, 0)})`),
    ]);
  }

  function attemptsBlock(page) {
    if (!page.attempts?.length) return null;
    return el('details', { className: 'attempts' }, [
      el('summary', { text: `Methods tried on this page (${page.attempts.length})` }),
      el('table', { className: 'metrics attempts-table' }, [
        el('thead', {}, el('tr', {}, ['Method', 'Checks', 'Score', 'Strokes kept', 'Thickness', 'Notes'].map((h) => el('th', { scope: 'col', text: h })))),
        el('tbody', {}, page.attempts.map((a) => el('tr', { className: a.chosen ? 'is-chosen' : '' }, [
          el('td', { text: `${a.chosen ? '✓ ' : ''}${a.label}` }),
          el('td', { text: a.pass ? 'passed' : 'failed' }),
          el('td', { text: num(a.quality) }),
          el('td', { text: pct(a.textPreserved, 1) }),
          el('td', { text: signedPct(a.strokeWeightChange) }),
          el('td', { className: 'cell-note', text: (a.reasons || []).join('; ') }),
        ]))),
      ]),
    ]);
  }

  function overrideBlock(page) {
    const select = el('select', { id: 'page-strategy', 'aria-label': 'Strategy for this page' },
      store.strategies.map((s) => el('option', { value: s.id, text: s.label })));
    select.value = page.requestedStrategy || 'auto';
    const apply = el('button', { type: 'button', className: 'btn btn-secondary', text: page.busy ? 'Applying…' : 'Apply to this page' });
    const sync = () => { apply.disabled = page.busy || store.locked || select.value === (page.requestedStrategy || 'auto'); };
    select.disabled = page.busy || store.locked;
    select.addEventListener('change', sync);
    apply.addEventListener('click', () => store.overridePage(page.index, { strategy: select.value }));
    sync();
    return el('div', { className: 'override' }, [
      el('label', { for: 'page-strategy', text: 'Change the strategy for this page' }),
      el('div', { className: 'override-row' }, [select, apply]),
    ]);
  }

  const OP_STATE = { removed: 'removed', corrected: 'corrected', reduced: 'reduced', undone: 'left as it was' };

  function edgeBlock(page) {
    const e = page.edges;
    const original = page.requestedStrategy === 'original';
    const toggle = el('input', { type: 'checkbox', id: 'page-edge-cleaning' });
    toggle.checked = page.edgeCleaning && !original;
    toggle.disabled = page.busy || store.locked || original || Boolean(page.error);
    toggle.addEventListener('change', () => store.overridePage(page.index, { edgeCleaning: toggle.checked }));
    const children = [
      el('div', { className: 'detail-heading' }, [
        el('strong', { text: 'Edge cleaning' }),
        el('label', { className: 'check' }, [toggle, 'Clean the edges of this page']),
      ]),
      el('p', { className: 'small', id: 'edge-summary', text: e?.summary ?? 'No edge information is available for this page.' }),
    ];
    if (e?.operations?.length) {
      children.push(el('ul', { className: 'edge-ops', id: 'edge-ops' }, e.operations.map((op) => el('li', { className: op.action === 'undone' ? 'is-undone' : '' }, [
        `${op.label} · ${op.place}`,
        el('span', { className: 'op-state', text: OP_STATE[op.action] ?? op.action }),
        el('span', { className: 'cell-note', text: op.detail }),
      ]))));
    }
    if (e?.sides) {
      children.push(el('table', { className: 'metrics' }, [
        el('caption', { text: 'Text kept near each edge' }),
        ...['top', 'bottom', 'left', 'right'].map((side) => row(side.charAt(0).toUpperCase() + side.slice(1), e.sides[side].textPixels ? pct(e.sides[side].textKept, 1) : 'no text here')),
      ]));
    }
    if (e?.keptCount) {
      children.push(el('details', { className: 'attempts' }, [
        el('summary', { text: `Uncertain areas kept as they were (${e.keptCount})` }),
        el('ul', { className: 'reasons' }, e.kept.map((k) => el('li', { text: `${k.place}: ${k.reason}` }))),
      ]));
    }
    return el('div', { className: 'detail-block edge-block' }, children);
  }

  function noiseBlock(page) {
    const n = page.noise;
    const original = page.requestedStrategy === 'original';
    const toggle = el('input', { type: 'checkbox', id: 'page-noise-removal' });
    toggle.checked = page.noiseRemoval && !original;
    toggle.disabled = page.busy || store.locked || original || Boolean(page.error);
    toggle.addEventListener('change', () => store.overridePage(page.index, { noiseRemoval: toggle.checked }));
    const children = [
      el('div', { className: 'detail-heading' }, [
        el('strong', { text: 'Noise removal' }),
        el('label', { className: 'check' }, [toggle, 'Remove noise from this page']),
      ]),
      el('p', { className: 'small', id: 'noise-summary', text: n?.summary ?? 'No noise information is available for this page.' }),
    ];
    if (n?.enabled && n.method) {
      children.push(el('dl', { className: 'facts', id: 'noise-method' }, [
        el('dt', { text: 'Method' }), el('dd', { text: n.method.label }),
        el('dt', { text: 'Why' }), el('dd', { text: n.method.reason }),
      ]));
    }
    if (n?.operations?.length) {
      children.push(el('ul', { className: 'edge-ops', id: 'noise-ops' }, n.operations.map((op) => el('li', { className: op.action === 'undone' ? 'is-undone' : '' }, [
        op.label,
        el('span', { className: 'op-state', text: OP_STATE[op.action] ?? op.action }),
        el('span', { className: 'cell-note', text: op.detail }),
      ]))));
    }
    if (n?.applied && n.checks) {
      const c = n.checks;
      children.push(el('table', { className: 'metrics', id: 'noise-checks' }, [
        el('caption', { text: 'Safety checks (before → after noise removal)' }),
        row('Text strokes kept', pct(c.textPreserved, 1)),
        row('Stroke thickness', signedPct(Math.abs(c.strokeWeightChange) < 0.0005 ? 0 : c.strokeWeightChange)),
        row('Dots beside letters kept', `${c.dotsKept} of ${c.dotsBesideLetters}`, '(pulli, punctuation, diacritics)'),
        row('Readability', changeText(1, c.readabilityRatio) || '–'),
      ]));
    }
    if (n?.keptCount) {
      const reasons = new Map();
      for (const k of n.kept) reasons.set(k.reason, (reasons.get(k.reason) ?? 0) + 1);
      children.push(el('details', { className: 'attempts' }, [
        el('summary', { text: `Uncertain marks kept (${n.keptCount})` }),
        el('ul', { className: 'reasons' }, [...reasons.keys()].map((r) => el('li', { text: r.charAt(0).toUpperCase() + r.slice(1) }))),
      ]));
    }
    return el('div', { className: 'detail-block edge-block noise-block' }, children);
  }

  const CONFIDENCE = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' };
  const STAMP_STATE = { removed: 'removed', review: 'your decision is needed', kept: 'kept' };

  function stampItem(page, d) {
    const locked = page.busy || store.locked;
    const button = (text, className, run) => {
      const b = el('button', { type: 'button', className: `btn ${className}`, text });
      b.disabled = locked && text !== 'Show';
      b.addEventListener('click', run);
      return b;
    };
    const decide = (action) => () => store.overridePage(page.index, { stamp: { id: d.id, action } });
    const actions = [button('Show', 'btn-secondary', () => showStamp(d.id))];
    if (d.status !== 'removed' || (d.decision !== 'remove' && d.notes.length)) {
      const again = d.decision === 'remove';
      if (!again) actions.push(button(d.status === 'removed' ? 'Approve full removal' : 'Approve removal', 'btn-primary', decide('remove')));
    }
    if (d.status === 'removed') actions.push(button('Restore the original region', 'btn-secondary', decide('keep')));
    else if (d.decision !== 'keep') actions.push(button('Reject: this is not a stamp to remove', 'btn-secondary', decide('keep')));
    if (d.decision) actions.push(button('Undo my decision', 'btn-secondary', decide('auto')));
    return el('li', { className: `stamp-item is-${d.status}${d.id === stampId ? ' is-current' : ''}`, 'data-stamp': d.id }, [
      el('div', { className: 'stamp-head' }, [
        el('strong', { text: d.label }),
        el('span', { className: `confidence confidence-${d.confidence}`, text: CONFIDENCE[d.confidence] }),
        el('span', { className: 'op-state', text: STAMP_STATE[d.status] }),
      ]),
      el('p', { className: 'stamp-outcome', text: d.outcome }),
      el('p', { className: 'cell-note', text: `Why: ${d.reason}` }),
      d.doubt ? el('p', { className: 'cell-note', text: `Doubt: ${d.doubt}` }) : null,
      ...d.notes.map((n) => el('p', { className: 'cell-note', text: n })),
      el('div', { className: 'stamp-actions' }, actions),
    ]);
  }

  function stampBlock(page) {
    const s = page.stamps;
    const original = page.requestedStrategy === 'original';
    const toggle = el('input', { type: 'checkbox', id: 'page-stamp-removal' });
    toggle.checked = page.stampRemoval && !original;
    toggle.disabled = page.busy || store.locked || original || Boolean(page.error);
    toggle.addEventListener('change', () => store.overridePage(page.index, { stampRemoval: toggle.checked }));
    return el('div', { className: 'detail-block edge-block stamp-block' }, [
      el('div', { className: 'detail-heading' }, [
        el('strong', { text: 'Stamps' }),
        el('label', { className: 'check' }, [toggle, 'Detect and remove stamps on this page']),
      ]),
      el('p', { className: 'small', id: 'stamp-summary', text: s?.summary ?? 'No stamp information is available for this page.' }),
      s?.detections?.length ? el('ul', { className: 'stamp-list', id: 'stamp-list' }, s.detections.map((d) => stampItem(page, d))) : null,
    ]);
  }

  function watermarkBlock(page) {
    const p = planOf(page);
    const button = (text, className, place) => {
      const b = el('button', { type: 'button', className: `btn ${className}`, text });
      b.disabled = page.busy || store.locked;
      b.addEventListener('click', () => store.placeWatermark(page.index, place));
      return b;
    };
    const text = !watermark.checked ? 'Switched off: the PDF is generated without the watermark.' : p?.note ?? 'Finding the place…';
    return el('div', { className: 'detail-block edge-block watermark-block' }, [
      el('div', { className: 'detail-heading' }, [el('strong', { text: 'Watermark' })]),
      el('p', { className: 'small', id: 'watermark-summary', text }),
      watermark.checked && p?.box ? el('p', { className: 'cell-note', text: `Page ${p.pageMm.join(' × ')} mm · letters ${p.fontSize} pt` }) : null,
      watermark.checked && p?.status === 'none' ? el('div', { className: 'stamp-actions' }, [button('Place it over the page anyway', 'btn-secondary', 'anyway')]) : null,
      watermark.checked && p?.status === 'anyway' ? el('div', { className: 'stamp-actions' }, [button('Leave it out on this page', 'btn-secondary', 'auto')]) : null,
    ]);
  }

  function renderDetails(page) {
    const s = page.strategy || {};
    const strategyBlock = el('div', { className: 'detail-block' }, [
      el('div', { className: 'detail-heading' }, [
        el('span', { className: `strategy-badge ${toneOf(page)}`, text: s.label ?? '–' }),
        page.requestedStrategy && page.requestedStrategy !== 'auto' ? el('span', { className: 'manual-tag', text: 'chosen manually' }) : null,
      ]),
      el('dl', { className: 'facts' }, [
        el('dt', { text: 'Method' }), el('dd', { text: s.candidateLabel ?? '–' }),
        el('dt', { text: 'Output' }), el('dd', { text: outputKind(page) }),
        el('dt', { text: 'Detected' }), el('dd', { text: page.condition?.label ?? '–' }),
      ]),
      page.error ? el('p', { className: 'detail-warning', text: page.error }) : null,
      s.fallback && !page.error ? el('div', { className: 'detail-warning' }, [
        'No stronger method passed every quality check, so a conservative enhancement was used to keep the text safe.',
        s.fallbackReason ? el('details', {}, [el('summary', { text: 'Why' }), el('p', { className: 'small', text: s.fallbackReason })]) : null,
      ]) : null,
      page.condition?.reasons?.length ? el('ul', { className: 'reasons' }, page.condition.reasons.map((r) => el('li', { text: r }))) : null,
      overrideBlock(page),
    ]);
    details.replaceChildren(
      strategyBlock,
      el('div', { className: 'detail-block' }, [qualityTable(page.quality)]),
      el('div', { className: 'detail-block' }, [metricsTable(page)]),
      edgeBlock(page),
      noiseBlock(page),
      stampBlock(page),
      watermarkBlock(page),
      attemptsBlock(page),
    );
  }

  function renderPage() {
    const page = store.pages[current];
    if (!page) return;
    pageNumber.value = String(current + 1);
    pageNumber.max = String(store.pages.length);
    pageTotal.textContent = String(store.pages.length);
    prev.disabled = current === 0;
    next.disabled = current === store.pages.length - 1;
    for (const t of thumbs) t.setAttribute('aria-selected', String(Number(t.dataset.index) === current));
    renderViewer(page);
    renderDetails(page);
  }

  // ---------- summary, build and download ----------
  function renderSummary() {
    const job = store.job;
    const n = store.pages.length;
    const failed = store.pages.filter((p) => p.error).length;
    const fallbacks = store.pages.filter((p) => p.strategy?.fallback && !p.error).length;
    const parts = [`${plural(n, 'page')} analysed`];
    if (job?.edgesCleaned) parts.push(`edges cleaned on ${job.edgesCleaned}`);
    if (job?.noiseRemoved) parts.push(`noise removed on ${job.noiseRemoved}`);
    if (job?.stampsRemoved) parts.push(`${plural(job.stampsRemoved, 'stamp')} removed`);
    if (job?.stampsToReview) parts.push(`${plural(job.stampsToReview, 'possible stamp')} waiting for your decision`);
    const full = watermark.checked ? (plan ?? []).filter((p) => p.status === 'none').map((p) => p.index + 1) : [];
    if (full.length) parts.push(`no free space for the watermark on page ${full.slice(0, 12).join(', ')}${full.length > 12 ? ', …' : ''}`);
    if (failed) parts.push(`${failed} kept unchanged because they could not be processed`);
    if (fallbacks) parts.push(`${fallbacks} enhanced conservatively`);
    summary.textContent = `${parts.join(' · ')}. Compare each page, change any strategy if needed, then generate the PDF.`;
    strategySummary.replaceChildren(...(job?.strategySummary ?? []).map(({ label, count }) => {
      const sample = store.pages.find((p) => p.strategy?.label === label);
      return el('span', { className: `strategy-badge ${sample ? toneOf(sample) : ''}`, text: `${label} · ${count}` });
    }));
  }

  function renderBuild() {
    const job = store.job;
    const busyPages = store.pages.some((p) => p.busy);
    buildButton.disabled = store.locked || busyPages;
    buildButton.textContent = store.building ? 'Generating PDF…' : job?.status === 'completed' ? 'Generate PDF again' : 'Generate PDF';
    buildNote.textContent = busyPages
      ? 'Waiting for page re-processing to finish…'
      : `The PDF uses the processed pages exactly as shown, at full resolution${watermark.checked ? ', and adds the watermark' : ', without the watermark'}. It is then made as small as possible without visible loss.`;

    buildProgress.hidden = !store.building;
    if (store.building) {
      const percent = job?.progress?.percent ?? 0;
      $('build-label').textContent = job?.progress?.message || 'Generating PDF…';
      $('build-percent').textContent = `${percent}%`;
      $('build-bar').style.width = `${percent}%`;
      buildProgress.querySelector('[role="progressbar"]').setAttribute('aria-valuenow', String(percent));
    }

    buildResult.className = 'result';
    compressedButton.disabled = store.building || !job?.output;
    if (compressedButton.disabled && compare === 'compressed') {
      setCompare('page');
      if (store.pages[current]) renderViewer(store.pages[current]);
    }
    if (!store.building && job?.status === 'completed' && job.output) {
      buildResult.hidden = false;
      buildResult.classList.add(job.output.compression?.met === false ? 'is-warning' : 'is-success');
      const meta = el('div', { className: 'result-meta', text: `${job.output.fileName} · ${plural(job.output.pages, 'page')} · ${formatMB(job.output.size)}` });
      const link = el('a', { className: 'btn btn-success btn-lg', href: job.output.downloadUrl, download: job.output.fileName, id: 'btn-download' }, ['Download PDF']);
      link.addEventListener('click', () => {
        meta.textContent = `${job.output.fileName} · Download started. For privacy, the PDF is deleted from the server a few minutes after download.`;
      });
      buildResult.replaceChildren(el('div', {}, [el('div', { className: 'result-title', text: resultTitle(job.output) }), meta, el('div', { className: 'result-meta', id: 'build-watermark', text: `${watermarkNote(job.output.watermark)}.` })]), link, compressionReport(job) ?? '');
    } else if (!store.building && job?.status === 'completed') {
      buildResult.hidden = false;
      buildResult.classList.add('is-error');
      buildResult.replaceChildren(el('div', {}, [
        el('div', { className: 'result-title', text: 'The PDF is no longer available' }),
        el('div', { className: 'result-meta', text: 'It was removed from the server after download. Click "Generate PDF again" to create it again.' }),
      ]));
    } else if (!store.building && job?.buildError) {
      buildResult.hidden = false;
      buildResult.classList.add('is-error');
      buildResult.replaceChildren(el('div', {}, [
        el('div', { className: 'result-title', text: 'The PDF could not be generated' }),
        el('div', { className: 'result-meta', text: job.buildError }),
      ]));
    } else {
      buildResult.hidden = true;
      buildResult.replaceChildren();
    }
  }

  buildButton.addEventListener('click', () => {
    buildButton.disabled = true; // immediate guard against double clicks
    store.buildPdf(pageSize.value, watermark.checked);
  });

  // ---------- store events ----------
  function renderAll() {
    const visible = store.inReview && !store.processing;
    card.hidden = !visible;
    if (!visible) {
      shownJobId = null;
      return;
    }
    if (shownJobId !== store.job.id) {
      shownJobId = store.job.id;
      current = 0;
      plan = null;
      buildStrip();
      renderPage();
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.focus({ preventScroll: true });
    }
    renderSummary();
    renderBuild();
  }

  store.addEventListener('pages', (e) => {
    const index = e.detail;
    if (Number.isInteger(index) && shownJobId === store.job?.id) {
      const page = store.pages[index];
      if (thumbs[index] && page) thumbContent(thumbs[index], page);
      if (index === current) renderPage();
      if (page && !page.busy) loadPlan();
      renderSummary();
      renderBuild();
      return;
    }
    shownJobId = null; // a new set of pages
    renderAll();
    loadPlan();
  });
  store.addEventListener('job', () => {
    renderAll();
    // Locking changes what can be clicked in the details panel.
    if (!card.hidden && store.pages[current]) {
      renderDetails(store.pages[current]);
      renderWatermark(store.pages[current]);
    }
  });
}
