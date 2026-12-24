import { badRequest } from '../utils/errors.js';

/**
 * Processing options accepted by the API, with defaults.
 *
 * Future phases add their switches here (e.g. `compress`) and a
 * matching stage in ./stages whose `isEnabled` reads them.
 */
export const PAGE_SIZES = Object.freeze({
  a4: { label: 'A4', width: 595.28, height: 841.89 },
  letter: { label: 'US Letter', width: 612, height: 792 },
  original: { label: 'Original image size', width: null, height: null },
});

/**
 * enhancement:
 *   none      Phase 1 behaviour: PDFs copied unchanged, images placed as-is
 *   adaptive  Phase 2: every page analysed and enhanced with its own strategy,
 *             then reviewed before the PDF is generated
 * edgeCleaning (adaptive mode only, Phase 3): remove dark borders, edge and
 * binding shadows, corner marks and isolated dots before a page is enhanced.
 * On unless it is set to false.
 * It can also be switched per page during review.
 * noiseRemoval (adaptive mode only, Phase 4): remove stray dots, specks,
 * scratches and background grain from the enhanced page, or keep the enhanced
 * page where that is not safe. On unless it is set to false; also per page.
 * stampRemoval (adaptive mode only, Phase 5): remove clearly recognised stamps
 * and ask the user about the others. On unless it is set to false; also per page.
 * watermark (Phase 6): "Classical Tamil Digital Library @CICT Chennai" at the bottom of every
 * page. On in adaptive mode unless it is set to false. In direct mode it must be asked
 * for (the web page does), because without it a PDF is returned as an exact copy.
 * The API default stays `none` so existing clients behave exactly as before.
 */
export const ENHANCEMENT_MODES = Object.freeze(['none', 'adaptive']);

export const DEFAULT_OPTIONS = Object.freeze({
  pageSize: 'a4',
  enhancement: 'none',
});

export const watermarkOn = (options) => options?.watermark ?? options?.enhancement === 'adaptive';

export function parseOptions(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('INVALID_OPTIONS', 'Processing options must be an object.');
  }
  const options = { ...DEFAULT_OPTIONS };
  if (raw.pageSize !== undefined) {
    if (!Object.hasOwn(PAGE_SIZES, raw.pageSize)) {
      throw badRequest('INVALID_OPTIONS', `Unknown page size "${raw.pageSize}". Use one of: ${Object.keys(PAGE_SIZES).join(', ')}.`);
    }
    options.pageSize = raw.pageSize;
  }
  if (raw.enhancement !== undefined) {
    if (!ENHANCEMENT_MODES.includes(raw.enhancement)) {
      throw badRequest('INVALID_OPTIONS', `Unknown enhancement mode "${raw.enhancement}". Use one of: ${ENHANCEMENT_MODES.join(', ')}.`);
    }
    options.enhancement = raw.enhancement;
  }
  for (const key of ['edgeCleaning', 'noiseRemoval', 'stampRemoval', 'watermark']) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'boolean') throw badRequest('INVALID_OPTIONS', `${key} must be true or false.`);
    options[key] = raw[key];
  }
  return options;
}
