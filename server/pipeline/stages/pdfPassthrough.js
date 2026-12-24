import fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_KINDS } from '../../utils/fileTypes.js';

/**
 * Phase 1: an uploaded PDF is delivered as a byte-for-byte copy, so its page
 * appearance is guaranteed to be unchanged.
 *
 * Later phases that need to modify pages (cleanup, watermark, compression)
 * will either insert a "rasterize PDF -> ctx.pages" stage after this one or
 * operate on ctx.document directly.
 */
export const pdfPassthroughStage = {
  id: 'pdf-passthrough',
  label: 'Preparing PDF copy',
  isEnabled: (ctx) => ctx.inputKind === FILE_KINDS.PDF,
  async run(ctx) {
    const [source] = ctx.inputs;
    const target = path.join(ctx.workDir, 'document.pdf');
    ctx.reportProgress(0, 1, 'Copying PDF');
    await fs.copyFile(source.path, target);
    ctx.document = { path: target, pages: source.pages };
    ctx.reportProgress(1, 1, 'PDF ready');
  },
};
