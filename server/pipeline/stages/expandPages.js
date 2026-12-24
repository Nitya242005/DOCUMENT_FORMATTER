import { pdfPageDpis, pdfWatermarked } from '../../imaging/pdfInfo.js';
import { FILE_KINDS } from '../../utils/fileTypes.js';

/**
 * Adaptive mode, step 1: turn the ordered inputs into an ordered list of
 * pages. Every image is one page; every PDF page is one page (rendered later,
 * on a worker, at its native resolution).
 */
export const expandPagesStage = {
  id: 'expand-pages',
  label: 'Preparing pages',
  isEnabled: (ctx) => ctx.options.enhancement === 'adaptive' && !ctx.pageTasks && !ctx.enhancedPages,
  async run(ctx) {
    const tasks = [];
    for (const input of ctx.inputs) {
      if (input.kind === FILE_KINDS.IMAGE) {
        tasks.push({
          sourceFileId: input.id,
          sourceName: input.relativePath || input.name,
          sourcePage: null,
          source: { type: 'image', path: input.path, format: input.type },
        });
      } else {
        const dpis = await pdfPageDpis(input.path);
        const watermarked = await pdfWatermarked(input.path);
        dpis.forEach((dpi, pageIndex) => tasks.push({
          sourceFileId: input.id,
          sourceName: input.name,
          sourcePage: pageIndex + 1,
          alreadyWatermarked: watermarked[pageIndex],
          source: { type: 'pdf', path: input.path, pageIndex, dpi },
        }));
      }
    }
    ctx.pageTasks = tasks.map((t, index) => ({ ...t, index, pageId: `p${String(index + 1).padStart(5, '0')}` }));
  },
};
