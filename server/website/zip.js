import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import yauzl from 'yauzl';
import yazl from 'yazl';

/**
 * The ZIP archive of the downloaded PDFs. The PDFs are stored as they are ("stored", not
 * compressed again: PDFs are compressed already, and this keeps every byte the same).
 * Names are UTF-8 (Tamil names stay readable); ZIP64 is used automatically for very large
 * archives. After writing, the archive is read back completely and every file is compared
 * with the downloaded file by its SHA-256 checksum before it is offered.
 */

/**
 * entries: [{ name, file, sha256, size }] (name is the path inside the ZIP); extras: [{ name, data }].
 * `onProgress(bytesWritten, totalBytes)`. Resolves with { size }.
 */
export async function writeZip(target, entries, extras = [], { onProgress = () => {}, signal } = {}) {
  const zip = new yazl.ZipFile();
  const total = entries.reduce((sum, e) => sum + e.size, 0);
  const mtime = new Date();
  for (const entry of entries) zip.addFile(entry.file, entry.name, { compress: false, mtime });
  for (const extra of extras) zip.addBuffer(Buffer.from(extra.data), extra.name, { compress: true, mtime });
  zip.end();
  const out = createWriteStream(target);
  let written = 0;
  zip.outputStream.on('data', (chunk) => {
    written += chunk.length;
    onProgress(Math.min(written, total), total);
  });
  const abort = () => {
    zip.outputStream.destroy(new Error('Cancelled'));
    out.destroy();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      zip.outputStream.on('error', reject);
      out.on('error', reject);
      out.on('close', resolve);
      zip.outputStream.pipe(out);
    });
  } catch (err) {
    await fs.rm(target, { force: true });
    throw err;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  return { size: (await fs.stat(target)).size };
}

/**
 * Read a ZIP back: every entry is unpacked and its SHA-256 compared with what was expected.
 * expected: Map name → sha256 (PDFs); every other entry must be in `others`.
 * Resolves with { files } or throws with the reason.
 */
export function verifyZip(target, expected, others = []) {
  return new Promise((resolve, reject) => {
    yauzl.open(target, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true, decodeStrings: true }, (err, zip) => {
      if (err) return reject(new Error(`The ZIP cannot be read: ${err.message}`));
      const seen = new Set();
      const fail = (message) => {
        zip.close();
        reject(new Error(message));
      };
      zip.on('error', (e) => fail(`The ZIP is damaged: ${e.message}`));
      zip.on('entry', (entry) => {
        const name = entry.fileName;
        if (seen.has(name)) return fail(`"${name}" is in the ZIP twice.`);
        seen.add(name);
        if (!expected.has(name) && !others.includes(name)) return fail(`"${name}" should not be in the ZIP.`);
        zip.openReadStream(entry, (e, stream) => {
          if (e) return fail(`"${name}" cannot be read: ${e.message}`);
          const hash = createHash('sha256');
          stream.on('data', (chunk) => hash.update(chunk));
          stream.on('error', (x) => fail(`"${name}" is damaged: ${x.message}`));
          stream.on('end', () => {
            if (expected.has(name) && hash.digest('hex') !== expected.get(name)) return fail(`"${name}" in the ZIP is not identical to the downloaded file.`);
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => {
        const missing = [...expected.keys(), ...others].find((name) => !seen.has(name));
        if (missing) return reject(new Error(`"${missing}" is missing in the ZIP.`));
        resolve({ files: seen.size });
      });
      zip.readEntry();
    });
  });
}
