/**
 * Low-level raster helpers for edge analysis. Everything works on 8-bit
 * single-channel buffers at full resolution and runs in linear time, so a
 * 10-megapixel page takes tens of milliseconds per pass.
 */

/**
 * Running max (or min) over a window of radius r (van Herk / Gil-Werman:
 * three comparisons per pixel whatever the radius). Rows are processed one
 * at a time and the vertical pass works on whole rows, so memory is read in
 * order (much faster than walking down columns on large pages).
 */
function extremeRows(src, width, height, r, isMax) {
  const out = new Uint8Array(src.length);
  const win = 2 * r + 1;
  const padded = width + 2 * r;
  const g = new Uint8Array(padded);
  const hh = new Uint8Array(padded);
  const line = new Uint8Array(padded);
  const pad = isMax ? 0 : 255;
  for (let y = 0; y < height; y += 1) {
    const base = y * width;
    line.fill(pad);
    line.set(src.subarray(base, base + width), r);
    if (isMax) {
      for (let k = 0; k < padded; k += 1) g[k] = k % win === 0 ? line[k] : (g[k - 1] > line[k] ? g[k - 1] : line[k]);
      for (let k = padded - 1; k >= 0; k -= 1) hh[k] = (k + 1) % win === 0 || k === padded - 1 ? line[k] : (hh[k + 1] > line[k] ? hh[k + 1] : line[k]);
      for (let k = 0; k < width; k += 1) out[base + k] = hh[k] > g[k + 2 * r] ? hh[k] : g[k + 2 * r];
    } else {
      for (let k = 0; k < padded; k += 1) g[k] = k % win === 0 ? line[k] : (g[k - 1] < line[k] ? g[k - 1] : line[k]);
      for (let k = padded - 1; k >= 0; k -= 1) hh[k] = (k + 1) % win === 0 || k === padded - 1 ? line[k] : (hh[k + 1] < line[k] ? hh[k + 1] : line[k]);
      for (let k = 0; k < width; k += 1) out[base + k] = hh[k] < g[k + 2 * r] ? hh[k] : g[k + 2 * r];
    }
  }
  return out;
}

function extremeColumns(src, width, height, r, isMax) {
  const win = 2 * r + 1;
  const rows = height + 2 * r;
  const pad = isMax ? 0 : 255;
  const row = (k) => k - r; // padded row k ↔ image row k - r
  const g = new Uint8Array(rows * width);
  const hh = new Uint8Array(rows * width);
  const take = (k, dst, off) => {
    const y = row(k);
    if (y < 0 || y >= height) dst.fill(pad, off, off + width);
    else dst.set(src.subarray(y * width, (y + 1) * width), off);
  };
  for (let k = 0; k < rows; k += 1) {
    const off = k * width;
    take(k, g, off);
    if (k % win !== 0) {
      const prev = off - width;
      if (isMax) { for (let x = 0; x < width; x += 1) if (g[prev + x] > g[off + x]) g[off + x] = g[prev + x]; }
      else { for (let x = 0; x < width; x += 1) if (g[prev + x] < g[off + x]) g[off + x] = g[prev + x]; }
    }
  }
  for (let k = rows - 1; k >= 0; k -= 1) {
    const off = k * width;
    take(k, hh, off);
    if ((k + 1) % win !== 0 && k !== rows - 1) {
      const nxt = off + width;
      if (isMax) { for (let x = 0; x < width; x += 1) if (hh[nxt + x] > hh[off + x]) hh[off + x] = hh[nxt + x]; }
      else { for (let x = 0; x < width; x += 1) if (hh[nxt + x] < hh[off + x]) hh[off + x] = hh[nxt + x]; }
    }
  }
  const out = new Uint8Array(src.length);
  for (let y = 0; y < height; y += 1) {
    const a = y * width;          // h at padded row y
    const b = (y + 2 * r) * width; // g at padded row y + 2r
    const o = y * width;
    if (isMax) { for (let x = 0; x < width; x += 1) out[o + x] = hh[a + x] > g[b + x] ? hh[a + x] : g[b + x]; }
    else { for (let x = 0; x < width; x += 1) out[o + x] = hh[a + x] < g[b + x] ? hh[a + x] : g[b + x]; }
  }
  return out;
}

export const maxFilter = (src, w, h, r) => extremeColumns(extremeRows(src, w, h, r, true), w, h, r, true);
export const minFilter = (src, w, h, r) => extremeColumns(extremeRows(src, w, h, r, false), w, h, r, false);

/**
 * Grey closing (max then min filter, square window). Dark structures thinner
 * than 2r+1 (text strokes, thin lines, dots) disappear; the paper level and
 * large dark areas (borders, scanner background, shadows) remain, with their
 * outlines in place. This is the local "background" of every pixel.
 */
export function closeGray(src, width, height, r) {
  return minFilter(maxFilter(src, width, height, r), width, height, r);
}

/** Mean over a (2r+1)² window, edges clamped. Returns Uint8Array. */
export function boxBlur(src, width, height, r) {
  if (r <= 0) return Uint8Array.from(src);
  const tmp = new Float32Array(src.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let acc = 0;
    for (let k = -r; k <= r; k += 1) acc += src[row + Math.min(width - 1, Math.max(0, k))];
    for (let x = 0; x < width; x += 1) {
      tmp[row + x] = acc;
      acc += src[row + Math.min(width - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  // Vertical pass, one row at a time: a running column sum per x.
  const out = new Uint8Array(src.length);
  const acc = new Float64Array(width);
  const rowOf = (y) => Math.min(height - 1, Math.max(0, y)) * width;
  for (let k = -r; k <= r; k += 1) {
    const o = rowOf(k);
    for (let x = 0; x < width; x += 1) acc[x] += tmp[o + x];
  }
  const norm = 1 / ((2 * r + 1) * (2 * r + 1));
  for (let y = 0; y < height; y += 1) {
    const o = y * width;
    const add = rowOf(y + r + 1);
    const sub = rowOf(y - r);
    for (let x = 0; x < width; x += 1) {
      out[o + x] = Math.round(acc[x] * norm);
      acc[x] += tmp[add + x] - tmp[sub + x];
    }
  }
  return out;
}

/** Summed-area table of a 0/1 mask, (w+1)×(h+1). */
export function integralMask(mask, width, height) {
  const W = width + 1;
  const sat = new Int32Array(W * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      rowSum += mask[y * width + x] ? 1 : 0;
      sat[(y + 1) * W + x + 1] = sat[y * W + x + 1] + rowSum;
    }
  }
  return { sat, W };
}

/** Count of set pixels in the inclusive rectangle [x0..x1]×[y0..y1] (clipped). */
export function rectCount({ sat, W }, width, height, x0, y0, x1, y1) {
  const a = Math.max(0, x0);
  const b = Math.max(0, y0);
  const c = Math.min(width - 1, x1);
  const d = Math.min(height - 1, y1);
  if (c < a || d < b) return 0;
  return sat[(d + 1) * W + c + 1] - sat[b * W + c + 1] - sat[(d + 1) * W + a] + sat[b * W + a];
}

/**
 * 8-connected components of a 0/1 mask (two-pass union-find).
 * Returns { labels (Int32Array, 0 = background), count, area, x0, y0, x1, y1 }
 * where the per-component arrays are indexed by label (1..count).
 */
export function labelComponents(mask, width, height) {
  // Works on runs of set pixels in each row: a run touches the runs of the row above that
  // overlap it or touch it diagonally. Labels are numbered by the first pixel of each part, in
  // reading order, exactly as a pixel-by-pixel labelling numbers them.
  const n = width * height;
  const labels = new Int32Array(n);
  let cap = 1024;
  let runStart = new Int32Array(cap);
  let runEnd = new Int32Array(cap);
  let runRow = new Int32Array(cap);
  let runLabel = new Int32Array(cap);
  let parent = new Int32Array(1024);
  let runs = 0;
  let next = 1;
  const find = (a) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  let prevFrom = 0;
  let prevTo = 0; // runs of the row above: [prevFrom, prevTo)
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const from = runs;
    let p = prevFrom;
    let x = 0;
    while (x < width) {
      if (!mask[row + x]) {
        x += 1;
        continue;
      }
      const s = x;
      while (x < width && mask[row + x]) x += 1;
      const e = x - 1;
      // Runs above that end before s - 1 cannot touch this run or any later one.
      while (p < prevTo && runEnd[p] < s - 1) p += 1;
      let l = 0;
      for (let q = p; q < prevTo && runStart[q] <= e + 1; q += 1) {
        const r = find(runLabel[q]);
        if (!l) l = r;
        else if (r !== l) {
          if (r < l) {
            parent[l] = r;
            l = r;
          } else parent[r] = l;
        }
      }
      if (!l) {
        if (next >= parent.length) {
          const grown = new Int32Array(parent.length * 2);
          grown.set(parent);
          parent = grown;
        }
        parent[next] = next;
        l = next;
        next += 1;
      }
      if (runs >= cap) {
        cap *= 2;
        const grow = (a) => { const g = new Int32Array(cap); g.set(a); return g; };
        runStart = grow(runStart);
        runEnd = grow(runEnd);
        runRow = grow(runRow);
        runLabel = grow(runLabel);
      }
      runStart[runs] = s;
      runEnd[runs] = e;
      runRow[runs] = y;
      runLabel[runs] = l;
      runs += 1;
    }
    prevFrom = from;
    prevTo = runs;
  }
  // Resolve to compact labels 1..count.
  const remap = new Int32Array(next);
  let count = 0;
  for (let l = 1; l < next; l += 1) {
    if (find(l) === l) {
      count += 1;
      remap[l] = count;
    }
  }
  for (let l = 1; l < next; l += 1) remap[l] = remap[find(l)];
  const area = new Int32Array(count + 1);
  const x0 = new Int32Array(count + 1).fill(width);
  const y0 = new Int32Array(count + 1).fill(height);
  const x1 = new Int32Array(count + 1).fill(-1);
  const y1 = new Int32Array(count + 1).fill(-1);
  for (let k = 0; k < runs; k += 1) {
    const l = remap[runLabel[k]];
    const s = runStart[k];
    const e = runEnd[k];
    const y = runRow[k];
    labels.fill(l, y * width + s, y * width + e + 1);
    area[l] += e - s + 1;
    if (s < x0[l]) x0[l] = s;
    if (e > x1[l]) x1[l] = e;
    if (y < y0[l]) y0[l] = y;
    if (y > y1[l]) y1[l] = y;
  }
  return { labels, count, area, x0, y0, x1, y1 };
}

/**
 * Multi-source breadth-first growth from `seed` through `allowed` pixels,
 * at most `steps` pixels (8-connected). Returns a 0/1 mask of the pixels
 * reached (seeds included).
 */
export function geodesicGrow(seed, allowed, width, height, steps) {
  const out = Uint8Array.from(seed);
  let frontier = [];
  for (let i = 0; i < seed.length; i += 1) if (seed[i]) frontier.push(i);
  for (let s = 0; s < steps && frontier.length; s += 1) {
    const nextFrontier = [];
    for (const i of frontier) {
      const x = i % width;
      const y = (i - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = yy * width + xx;
          if (!out[j] && allowed[j]) {
            out[j] = 1;
            nextFrontier.push(j);
          }
        }
      }
    }
    frontier = nextFrontier;
  }
  return out;
}
