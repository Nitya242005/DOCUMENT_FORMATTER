import sharp from 'sharp';

/**
 * Load an image as 8-bit sRGB with EXIF rotation applied and transparency
 * flattened onto white. The page is only resized if it exceeds `maxPixels`
 * (a memory safeguard for extremely large scans); callers are told.
 */
export async function loadRgb(input, { maxPixels = Infinity } = {}) {
  const meta = await sharp(input, { limitInputPixels: false }).metadata();
  const swap = (meta.orientation ?? 1) >= 5;
  const srcW = swap ? meta.height : meta.width;
  const srcH = swap ? meta.width : meta.height;
  let pipeline = sharp(input, { limitInputPixels: false }).rotate().flatten({ background: '#ffffff' }).toColourspace('srgb');
  let width = srcW;
  let height = srcH;
  const limited = srcW * srcH > maxPixels;
  if (limited) {
    const f = Math.sqrt(maxPixels / (srcW * srcH));
    width = Math.max(1, Math.floor(srcW * f));
    height = Math.max(1, Math.floor(srcH * f));
    pipeline = pipeline.resize(width, height, { fit: 'fill', kernel: 'lanczos3' });
  }
  const { data, info } = await pipeline.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    rgb: new Uint8Array(data.buffer, data.byteOffset, data.length),
    width: info.width,
    height: info.height,
    density: meta.density ?? null,
    limited,
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}

/** Rebuild an RGB raster from interleaved RGBA, compositing onto white. */
export function rgbaToRgb(rgba, width, height) {
  const out = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; j < out.length; i += 4, j += 3) {
    const a = rgba[i + 3] / 255;
    out[j] = rgba[i] * a + 255 * (1 - a) + 0.5;
    out[j + 1] = rgba[i + 1] * a + 255 * (1 - a) + 0.5;
    out[j + 2] = rgba[i + 2] * a + 255 * (1 - a) + 0.5;
  }
  return out;
}

const raw = (data, width, height, channels) => sharp(data, { raw: { width, height, channels }, limitInputPixels: false });

/** Lossless PNG (8-bit grey or RGB). */
export function savePng(data, width, height, channels, filePath, { compressionLevel = 6 } = {}) {
  return raw(data, width, height, channels).png({ compressionLevel, adaptiveFiltering: false }).toFile(filePath);
}

/** RGBA overlay (transparent PNG), e.g. the detected-regions layer of the review screen. */
export function saveOverlay(rgba, width, height, filePath) {
  return raw(rgba, width, height, 4).png({ compressionLevel: 6 }).toFile(filePath);
}

/** Downscaled JPEG preview for the comparison viewer (never used in the PDF). */
export function savePreview(data, width, height, channels, filePath, maxSide) {
  return raw(data, width, height, channels)
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
    .jpeg({ quality: 88, chromaSubsampling: '4:4:4' })
    .toFile(filePath);
}
