/** Least squares for v ≈ b·x over a list of { v, b }. */
export function leastSquares(rows) {
  const m = rows[0].b.length;
  const a = Array.from({ length: m }, (_, i) => Array.from({ length: m + 1 }, (_x, j) => (i === j ? 1e-6 : 0)));
  for (const { v, b } of rows) {
    for (let i = 0; i < m; i += 1) {
      for (let j = 0; j < m; j += 1) a[i][j] += b[i] * b[j];
      a[i][m] += b[i] * v;
    }
  }
  for (let i = 0; i < m; i += 1) {
    for (let k = 0; k < m; k += 1) {
      if (k === i) continue;
      const f = a[k][i] / a[i][i];
      for (let j = i; j <= m; j += 1) a[k][j] -= f * a[i][j];
    }
  }
  return a.map((row, i) => row[m] / row[i]);
}
