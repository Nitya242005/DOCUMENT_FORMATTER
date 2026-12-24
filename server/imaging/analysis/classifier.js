/**
 * Page condition classifier: turns measurements (analyzePage) into a
 * condition, a set of flags and human-readable reasons. Each page is
 * classified on its own; nothing is shared between pages.
 *
 * Thresholds are calibrated on the synthetic ground-truth set in
 * scripts/evaluate-enhancement.js and can be tuned here in one place.
 */
export const THRESHOLDS = Object.freeze({
  blankCoverage: 0.0015,
  colourYellowness: 10,
  colourSaturation: 0.1,
  uneven: 0.12,
  fadedInkContrast: 0.55,
  fadedRegionContrast: 0.45,
  darkPaper: 175,
  overexposedPaper: 250,
  cleanPaper: 235,
  cleanInk: 80,
  cleanUneven: 0.07,
  cleanFlatMidtone: 0.01,
  cleanNoise: 6,
  lowResolutionShortSide: 1000,
  thinStroke: 2.5,
  illustrationMidtone: 0.04,
  noisy: 8,
});

export const CATEGORIES = Object.freeze({
  minimal: { label: 'Minimal Enhancement', description: 'Already clean black & white: preserved with at most a gentle tone adjustment.' },
  grayscale: { label: 'Grayscale Optimization', description: 'Background normalised and text/background separation improved; kept in grayscale unless B&W is measurably better.' },
  faded: { label: 'Faded Text Enhancement', description: 'Weak strokes recovered with local contrast restoration and adaptive thresholding.' },
  aged: { label: 'Aged Paper Correction', description: 'Paper discolouration neutralised to white while preserving ink strokes.' },
  illumination: { label: 'Uneven Illumination Correction', description: 'Shading and lighting gradients removed so every region is equally readable.' },
  exposure: { label: 'Exposure Correction', description: 'Dark or over-exposed scan corrected without clipping text detail.' },
});

const pct = (v) => `${Math.round(v * 100)}%`;

export function classifyPage(m) {
  const T = THRESHOLDS;
  const flags = {
    blank: m.inkCoverage < T.blankCoverage,
    colourCast: m.paperYellowness >= T.colourYellowness || m.paperSaturation >= T.colourSaturation,
    uneven: m.unevenness >= T.uneven,
    faded: m.inkContrast < T.fadedInkContrast || m.faintestInkContrast < T.fadedRegionContrast,
    dark: m.paperLevel < T.darkPaper,
    overexposed: m.paperLevel >= T.overexposedPaper && m.inkContrast < T.fadedInkContrast,
    lowResolution: m.shortSide < T.lowResolutionShortSide,
    thinStrokes: m.strokeWidth > 0 && m.strokeWidth < T.thinStroke,
    illustrations: m.flatMidtoneFraction >= T.illustrationMidtone,
    noisy: m.noise >= T.noisy,
    blurry: m.strokeWidth >= 2 && m.edgeWidth > Math.max(3.5, m.strokeWidth),
  };
  flags.cleanBW = !flags.blank && !flags.colourCast && !flags.faded
    && m.unevenness < T.cleanUneven
    && m.paperLevel >= T.cleanPaper
    && m.inkLevel <= T.cleanInk
    && m.flatMidtoneFraction < T.cleanFlatMidtone
    && m.noise <= T.cleanNoise;
  flags.grayscaleSource = m.paperSaturation < 0.03 && m.inkSaturation < 0.05;

  const reasons = [];
  let category;
  if (flags.blank) {
    category = 'minimal';
    reasons.push('Almost no text detected (blank or near-blank page), so it is preserved as-is.');
  } else if (flags.cleanBW) {
    category = 'minimal';
    reasons.push(`Already clean: white paper (${m.paperLevel}/255), dark ink (${m.inkLevel}/255), even lighting.`);
  } else if (flags.uneven) {
    category = 'illumination';
    reasons.push(`Paper brightness varies from ${m.backgroundMin} to ${m.backgroundMax} across the page (${pct(m.unevenness)} variation).`);
  } else if (flags.colourCast) {
    category = 'aged';
    reasons.push(`Paper is discoloured (yellowness ${m.paperYellowness}, saturation ${pct(m.paperSaturation)}).`);
  } else if (flags.dark) {
    category = 'exposure';
    reasons.push(`Page is under-exposed (paper brightness ${m.paperLevel}/255).`);
  } else if (flags.faded) {
    category = 'faded';
    reasons.push(m.faintestInkContrast < T.fadedRegionContrast && m.inkContrast >= T.fadedInkContrast
      ? `Text is faint in parts of the page (faintest region: ink only ${pct(m.faintestInkContrast)} darker than paper).`
      : `Text is faint: ink is only ${pct(m.inkContrast)} darker than the paper.`);
  } else {
    category = 'grayscale';
    reasons.push(`Grayscale page with grey paper (${m.paperLevel}/255) and ink at ${m.inkLevel}/255.`);
  }

  // Secondary findings shape the parameters of the chosen strategy.
  if (category !== 'faded' && flags.faded && !flags.blank) reasons.push(`Text is also faint (ink contrast ${pct(Math.min(m.inkContrast, m.faintestInkContrast))}): local contrast restoration enabled.`);
  if (category !== 'aged' && flags.colourCast && !flags.cleanBW) reasons.push('Paper is also discoloured: colour-neutralising grey conversion used.');
  if (category !== 'illumination' && m.unevenness >= T.cleanUneven && !flags.cleanBW && !flags.blank) reasons.push(`Mild shading (${pct(m.unevenness)}) corrected.`);
  if (flags.overexposed) reasons.push('Scan is over-exposed (washed-out ink).');
  if (flags.thinStrokes) reasons.push(`Thin strokes (~${m.strokeWidth}px): thresholding kept conservative to protect fine characters.`);
  if (flags.lowResolution) reasons.push(`Low resolution (${m.width}×${m.height}): no hard black & white conversion, to avoid jagged edges.`);
  if (flags.illustrations) reasons.push('Contains continuous-tone areas (pictures or shading): kept in grayscale.');
  if (flags.noisy) reasons.push(`Noisy background (noise ${m.noise}).`);
  if (flags.blurry && !flags.lowResolution) reasons.push('Soft/blurred edges: gentle sharpening allowed.');

  return { category, label: CATEGORIES[category].label, flags, reasons };
}
