import { naturalCompare } from '../utils/format.js';

/** Read every entry of a directory (readEntries returns results in chunks). */
function readAllEntries(reader) {
  return new Promise((resolve, reject) => {
    const all = [];
    const next = () => reader.readEntries((batch) => {
      if (batch.length === 0) resolve(all);
      else {
        all.push(...batch);
        next();
      }
    }, reject);
    next();
  });
}

const entryToFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

async function collectFromDirectory(dirEntry) {
  const results = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await entryToFile(entry);
      results.push({ file, relativePath: entry.fullPath.replace(/^\/+/, '') });
    } else if (entry.isDirectory) {
      const children = await readAllEntries(entry.createReader());
      for (const child of children) await walk(child);
    }
  };
  await walk(dirEntry);
  // The browser returns folder contents in arbitrary order; use natural file-name order (1, 2, 10).
  return results.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));
}

/**
 * Drag-and-drop area plus the three pickers (PDF / images / folder).
 * Calls onFiles(entries, { fromFolder }) where entries = [{ file, relativePath }].
 */
export function initDropzone({ zone, inputs, onFiles, onError, isLocked }) {
  const pickers = { pdf: inputs.pdf, images: inputs.images, folder: inputs.folder };

  zone.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick]');
    if (btn && !isLocked()) pickers[btn.dataset.pick].click();
  });
  zone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === zone && !isLocked()) {
      e.preventDefault();
      pickers.images.click();
    }
  });

  const handleInput = (input, fromFolder) => {
    input.addEventListener('change', () => {
      let entries = [...input.files].map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
      if (fromFolder) entries.sort((a, b) => naturalCompare(a.relativePath, b.relativePath));
      input.value = ''; // allow choosing the same file again later
      onFiles(entries, { fromFolder });
    });
  };
  handleInput(pickers.pdf, false);
  handleInput(pickers.images, false);
  handleInput(pickers.folder, true);

  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  zone.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    zone.classList.add('is-dragover');
  });
  zone.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('is-dragover');
  });
  zone.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = isLocked() ? 'none' : 'copy';
  });
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    zone.classList.remove('is-dragover');
    if (isLocked()) return;

    // DataTransfer items must be read synchronously, before any await.
    const items = [...(e.dataTransfer.items || [])].filter((i) => i.kind === 'file');
    const sources = items.map((i) => ({ entry: i.webkitGetAsEntry?.(), file: i.getAsFile() }));
    let fromFolder = false;
    try {
      const entries = [];
      for (const { entry, file } of sources) {
        if (entry?.isDirectory) {
          fromFolder = true;
          entries.push(...await collectFromDirectory(entry));
        } else if (file) {
          entries.push({ file, relativePath: file.name });
        }
      }
      if (sources.length === 0) {
        for (const file of e.dataTransfer.files) entries.push({ file, relativePath: file.name });
      }
      onFiles(entries, { fromFolder });
    } catch {
      onError('The dropped folder could not be read. Try the "Choose folder" button instead.');
    }
  });

  // Stop the browser from opening files dropped outside the drop zone.
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

  return {
    setLocked(locked) {
      zone.classList.toggle('is-disabled', locked);
      zone.setAttribute('aria-disabled', String(locked));
    },
  };
}
