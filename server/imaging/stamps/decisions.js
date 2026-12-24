/**
 * The user's choices are remembered by place, so they survive a page being
 * processed again with other settings (which may shift an outline by a pixel).
 */
export function overlapShare(p, q) {
  const x = Math.min(p[2], q[2]) - Math.max(p[0], q[0]);
  const y = Math.min(p[3], q[3]) - Math.max(p[1], q[1]);
  if (x <= 0 || y <= 0) return 0;
  return (x * y) / Math.max(1, Math.min((p[2] - p[0]) * (p[3] - p[1]), (q[2] - q[0]) * (q[3] - q[1])));
}

/** Two boxes [x0, y0, x1, y1] that stand for the same stamp. */
export const sameSpot = (p, q) => overlapShare(p, q) > 0.6;
