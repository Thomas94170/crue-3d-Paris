import { describe, expect, it } from 'vitest';
import { computeClickedLambertFromOffset } from '../src/ui/MiniMap2D';
import { webMercatorMetersPerPixel } from '../src/geo/projection';

describe('MiniMap2D Web Mercator click calculation', () => {
  it('returns center Lambert-93 coordinates when clicking exact center (0, 0)', () => {
    const res = computeClickedLambertFromOffset(652295, 6861665, 0, 0, 15);
    expect(res.x).toBeCloseTo(652295, 6);
    expect(res.y).toBeCloseTo(6861665, 6);
  });

  it('offsets East (+X) and South (-Lambert Y) when clicking bottom-right', () => {
    const cx = 652295;
    const cy = 6861665;
    const mpp = webMercatorMetersPerPixel(48.853, 15);
    const res = computeClickedLambertFromOffset(cx, cy, 50, 40, 15);

    expect(res.x).toBeCloseTo(cx + 50 * mpp, 0);
    expect(res.y).toBeCloseTo(cy - 40 * mpp, 0);
  });
});
