import { api } from '../api.js';
import { formatBytes, plural } from '../utils/format.js';

/**
 * The ordered file list. Rendering is keyed: each item keeps its DOM node,
 * so large lists (hundreds of pages) and frequent progress updates stay fast.
 */
export function createFileList({ card, list, summary, template, store, buttons }) {
  const nodes = new Map();
  const dirty = new Set();
  let frame = 0;
  let dragKey = null;

  function createNode(item) {
    const li = template.content.firstElementChild.cloneNode(true);
    li.dataset.key = item.key;
    const node = {
      li,
      index: li.querySelector('.file-index'),
      thumb: li.querySelector('.file-thumb'),
      name: li.querySelector('.file-name'),
      meta: li.querySelector('.file-meta'),
      upload: li.querySelector('.file-upload'),
      fill: li.querySelector('.mini-fill'),
      up: li.querySelector('[data-action="up"]'),
      down: li.querySelector('[data-action="down"]'),
      remove: li.querySelector('[data-action="remove"]'),
      thumbState: null,
    };
    node.name.textContent = item.relativePath !== item.name ? item.relativePath : item.name;
    node.name.title = item.relativePath;
    node.remove.setAttribute('aria-label', `Remove ${item.name}`);
    nodes.set(item.key, node);
    return node;
  }

  function renderThumb(node, item) {
    const state = item.kind === 'pdf' ? 'pdf' : item.status === 'ready' && item.hasThumbnail ? 'img' : 'placeholder';
    if (node.thumbState === state) return;
    node.thumbState = state;
    node.thumb.classList.toggle('is-pdf', state === 'pdf');
    if (state === 'img') {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = api.thumbnailUrl(store.batchId, item.serverId);
      node.thumb.replaceChildren(img);
    } else {
      node.thumb.textContent = state === 'pdf' ? 'PDF' : item.name.split('.').pop().toUpperCase();
    }
  }

  function renderStatus(node, item) {
    const parts = [formatBytes(item.size)];
    let statusClass = '';
    if (item.status === 'queued') parts.push('Waiting to upload…');
    else if (item.status === 'uploading') parts.push(`Uploading ${Math.round(item.progress * 100)}%`);
    else if (item.status === 'ready') {
      if (item.kind === 'pdf') parts.push(plural(item.pages, 'page'));
      if (item.width && item.height) {
        parts.push(item.kind === 'pdf' ? `${item.orientation} pages` : `${item.width}×${item.height} px · ${item.orientation}`);
      }
      if (item.warnings?.length) statusClass = 'status-warning';
    }
    node.meta.replaceChildren(...parts.map((text, i) => {
      const span = document.createElement('span');
      span.textContent = text;
      if (i === parts.length - 1 && statusClass) span.className = statusClass;
      return span;
    }));
    if (item.status === 'ready' && item.warnings?.length) {
      const warn = document.createElement('span');
      warn.className = 'status-warning';
      warn.textContent = '⚠ ' + item.warnings[0];
      node.meta.append(warn);
    }
    node.upload.hidden = item.status === 'ready';
    node.fill.style.width = `${Math.round(item.progress * 100)}%`;
    renderThumb(node, item);
  }

  function renderPositions() {
    const locked = store.locked;
    const count = store.items.length;
    store.items.forEach((item, idx) => {
      const node = nodes.get(item.key);
      node.index.textContent = `${idx + 1}.`;
      node.up.disabled = locked || idx === 0;
      node.down.disabled = locked || idx === count - 1;
      node.remove.disabled = locked;
      node.li.querySelector('.drag-handle').disabled = locked;
    });
  }

  function renderSummary() {
    const items = store.items;
    card.hidden = items.length === 0;
    list.classList.toggle('single', items.length <= 1 || store.inputKind === 'pdf');
    const uploading = items.filter((i) => i.status !== 'ready').length;
    const kindLabel = store.inputKind === 'pdf' ? plural(items.length, 'PDF') : plural(items.length, 'image');
    const pages = store.totalPages;
    const html = [`<strong>${kindLabel}</strong>`, `<strong>${plural(pages, 'page')}</strong>`, formatBytes(store.totalBytes)];
    if (uploading) html.push(`${uploading} still uploading`);
    summary.innerHTML = html.join(' · ');
    const imageTools = store.inputKind === 'image' && items.length > 1 && !store.locked;
    buttons.sort.hidden = !(store.inputKind === 'image' && items.length > 1);
    buttons.reverse.hidden = buttons.sort.hidden;
    buttons.sort.disabled = !imageTools;
    buttons.reverse.disabled = !imageTools;
    buttons.reset.disabled = false;
    document.getElementById('reorder-hint').hidden = buttons.sort.hidden;
  }

  /** Structural sync: add/remove/reorder nodes to match store.items. */
  function sync() {
    const keys = new Set(store.items.map((i) => i.key));
    for (const [key, node] of nodes) {
      if (!keys.has(key)) {
        node.li.remove();
        nodes.delete(key);
      }
    }
    store.items.forEach((item, idx) => {
      let node = nodes.get(item.key);
      if (!node) {
        node = createNode(item);
        renderStatus(node, item);
      }
      if (list.children[idx] !== node.li) list.insertBefore(node.li, list.children[idx] ?? null);
    });
    renderPositions();
    renderSummary();
  }

  /** Progress updates are batched to one repaint per animation frame. */
  function scheduleItem(item) {
    dirty.add(item.key);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      for (const key of dirty) {
        const item = store.items.find((i) => i.key === key);
        const node = nodes.get(key);
        if (item && node) renderStatus(node, item);
      }
      dirty.clear();
      renderSummary();
    });
  }

  // ----- actions (event delegation) -----
  list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const key = btn.closest('.file-item').dataset.key;
    if (btn.dataset.action === 'remove') store.removeItem(key);
    if (btn.dataset.action === 'up') store.move(key, -1);
    if (btn.dataset.action === 'down') store.move(key, 1);
    if (btn.dataset.action !== 'remove') {
      // keep keyboard focus on the moved item's button
      requestAnimationFrame(() => {
        const target = nodes.get(key)?.[btn.dataset.action];
        (target && !target.disabled ? target : nodes.get(key)?.remove)?.focus();
      });
    }
  });

  // ----- drag-and-drop reordering -----
  const clearMarkers = () => list.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
  list.addEventListener('dragstart', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle || store.locked) {
      e.preventDefault();
      return;
    }
    const li = handle.closest('.file-item');
    dragKey = li.dataset.key;
    li.classList.add('is-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragKey);
    e.dataTransfer.setDragImage(li, 20, 20);
  });
  list.addEventListener('dragover', (e) => {
    if (!dragKey) return;
    const li = e.target.closest('.file-item');
    if (!li) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = li.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    clearMarkers();
    if (li.dataset.key !== dragKey) li.classList.add(after ? 'drop-after' : 'drop-before');
  });
  list.addEventListener('drop', (e) => {
    if (!dragKey) return;
    e.preventDefault();
    e.stopPropagation();
    const li = e.target.closest('.file-item');
    if (li && li.dataset.key !== dragKey) {
      const after = li.classList.contains('drop-after');
      const from = store.items.findIndex((i) => i.key === dragKey);
      let to = store.items.findIndex((i) => i.key === li.dataset.key) + (after ? 1 : 0);
      if (from < to) to -= 1;
      store.moveTo(dragKey, to);
    }
    clearMarkers();
  });
  list.addEventListener('dragend', () => {
    nodes.get(dragKey)?.li.classList.remove('is-dragging');
    dragKey = null;
    clearMarkers();
  });

  store.addEventListener('items', sync);
  store.addEventListener('item', (e) => scheduleItem(e.detail));
  store.addEventListener('job', () => {
    renderPositions();
    renderSummary();
  });
  return { sync };
}
