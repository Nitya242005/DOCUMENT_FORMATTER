/** Undo the PNG row filters: every row starts with the number of its filter. */
export function undoPng(data, stride, height, unit) {
  const out = Buffer.allocUnsafe(stride * height);
  for (let y = 0, i = 0; y < height; y += 1) {
    const type = data[i];
    i += 1;
    if (type > 4) throw new Error('Unknown row filter');
    const row = y * stride;
    for (let x = 0; x < stride; x += 1, i += 1) {
      const a = x >= unit ? out[row + x - unit] : 0;
      const b = y ? out[row + x - stride] : 0;
      let guess = 0;
      if (type === 1) guess = a;
      else if (type === 2) guess = b;
      else if (type === 3) guess = (a + b) >> 1;
      else if (type === 4) {
        const c = y && x >= unit ? out[row + x - stride - unit] : 0;
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        guess = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[row + x] = data[i] + guess;
    }
  }
  return out;
}
