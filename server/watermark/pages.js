import { layoutPage } from '../pipeline/stages/imagesToPdf.js';
import { PAGE_SIZES } from '../pipeline/options.js';
import { findFreeSpace } from './freeSpace.js';
import { choosePlaces } from './layout.js';

/**
 * Where the image of a reviewed page lies on its PDF page. PDF pages keep their exact
 * original size; images follow the page-size option.
 */
export function sheetOf(record, pixelWidth, pixelHeight, pageSize) {
  if (record.pageWidthPt && record.pageHeightPt) {
    return { pageWidth: record.pageWidthPt, pageHeight: record.pageHeightPt, x: 0, y: 0, drawWidth: record.pageWidthPt, drawHeight: record.pageHeightPt };
  }
  // A page processed at reduced size keeps the physical size of its source.
  const density = record.limited && record.sourceWidth ? (record.density ?? 300) * (pixelWidth / record.sourceWidth) : record.density;
  return layoutPage(pixelWidth, pixelHeight, pageSize, density);
}

/** Free space of one finished page, for every page size it may be printed on: { [pageSize | 'pdf']: space }. */
export async function measurePage(record, raster) {
  const keys = record.pageWidthPt ? ['pdf'] : Object.keys(PAGE_SIZES);
  const spaces = await Promise.all(keys.map((key) => findFreeSpace(raster, sheetOf(record, raster.width, raster.height, key))));
  return Object.fromEntries(keys.map((key, i) => [key, spaces[i]]));
}

/** The measured space of a reviewed page, or undefined when it has not been measured. */
export const spaceOf = (record, pageSize) => record.watermarkSpace?.[record.pageWidthPt ? 'pdf' : pageSize];

/**
 * The planned watermark of every reviewed page. null for a page that could not be
 * processed: its place is found when the PDF is generated.
 */
export function planPages(records, pageSize) {
  const known = records.filter((r) => r.width && spaceOf(r, pageSize));
  const sheets = known.map((r) => sheetOf(r, r.width, r.height, pageSize));
  const plans = choosePlaces(known.map((r, i) => ({
    width: sheets[i].pageWidth, height: sheets[i].pageHeight, space: spaceOf(r, pageSize), already: Boolean(r.alreadyWatermarked), anyway: Boolean(r.watermarkAnyway),
  })));
  const byRecord = new Map(known.map((r, i) => [r, { ...plans[i], sheet: sheets[i] }]));
  return records.map((r) => byRecord.get(r) ?? null);
}
