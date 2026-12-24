import { api } from './api.js';
import { store } from './store.js';
import { initTabs } from './components/tabs.js';
import { initDropzone } from './components/dropzone.js';
import { createNotices } from './components/notices.js';
import { createFileList } from './components/fileList.js';
import { createProcessPanel } from './components/processPanel.js';
import { createReviewPanel } from './components/reviewPanel.js';
import { initUrlPanel } from './components/urlPanel.js';

const $ = (id) => document.getElementById(id);

const FALLBACK_LIMITS = { maxFilesPerBatch: 2000 };

async function start() {
  initTabs(document.querySelector('.mode-tabs'));

  const notices = createNotices($('notices'));
  store.addEventListener('notice', (e) => notices.add(e.detail));

  try {
    const cfg = await api.getConfig();
    store.limits = cfg.limits;
    store.strategies = cfg.strategies ?? [];
  } catch {
    store.limits = FALLBACK_LIMITS;
    notices.add({ type: 'error', title: 'Could not connect to the server. Uploads will not work until it is running.' });
  }

  const dropzone = initDropzone({
    zone: $('dropzone'),
    inputs: { pdf: $('input-pdf'), images: $('input-images'), folder: $('input-folder') },
    onFiles: (entries, opts) => store.addEntries(entries, opts),
    onError: (message) => notices.add({ type: 'error', title: message }),
    isLocked: () => store.locked,
  });

  createFileList({
    card: $('files-card'),
    list: $('file-list'),
    summary: $('files-summary'),
    template: $('file-item-template'),
    store,
    buttons: { sort: $('btn-sort'), reverse: $('btn-reverse'), reset: $('btn-reset') },
  });

  createProcessPanel({
    store,
    refs: {
      card: $('process-card'),
      summary: $('process-summary'),
      enhancement: $('enhancement'),
      edgeCleaning: $('edge-cleaning'),
      edgeField: $('edge-field'),
      noiseRemoval: $('noise-removal'),
      noiseField: $('noise-field'),
      stampRemoval: $('stamp-removal'),
      stampField: $('stamp-field'),
      watermark: $('watermark'),
      pageSize: $('page-size'),
      pageSizeField: $('pagesize-field'),
      pdfNote: $('pdf-note'),
      pdfEnhanceNote: $('pdf-enhance-note'),
      button: $('btn-process'),
      progress: $('progress'),
      progressLabel: $('progress-label'),
      progressPercent: $('progress-percent'),
      progressBar: $('progress-bar'),
      result: $('result'),
    },
  });

  createReviewPanel({ store, card: $('review-card'), pageSize: $('page-size'), watermark: $('watermark') });

  initUrlPanel({ form: $('url-form'), input: $('url-input'), submit: $('url-submit'), output: $('url-result') });

  $('btn-sort').addEventListener('click', () => store.sortByName());
  $('btn-reverse').addEventListener('click', () => store.reverse());
  $('btn-reset').addEventListener('click', async () => {
    const message = store.locked
      ? 'A document is being processed. Cancel it and remove all files?'
      : `Remove all ${store.items.length} file(s) and start over?`;
    if (!window.confirm(message)) return;
    await store.reset();
    notices.clear();
    notices.add({ type: 'info', title: 'All files were removed.' });
  });

  store.addEventListener('job', () => dropzone.setLocked(store.locked));

  // Warn before leaving the page with work in progress.
  window.addEventListener('beforeunload', (e) => {
    if (store.isUploading || store.locked) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

start();
