import type { TileData } from '../types/tiles';

/**
 * Bilinearly interpolate an elevation value on a regular grid.
 * u in [0, 1] runs West -> East (col 0 -> cols-1).
 * v in [0, 1] runs North -> South (row 0 -> rows-1).
 */
export function sampleHeightBilinear(
  grid: ArrayLike<number>,
  cols: number,
  rows: number,
  u: number,
  v: number,
): number {
  const clampedU = Math.max(0, Math.min(1, u));
  const clampedV = Math.max(0, Math.min(1, v));

  const fx = clampedU * (cols - 1);
  const fy = clampedV * (rows - 1);

  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(cols - 1, x0 + 1);
  const y1 = Math.min(rows - 1, y0 + 1);

  const tx = fx - x0;
  const ty = fy - y0;

  const h00 = grid[y0 * cols + x0];
  const h10 = grid[y0 * cols + x1];
  const h01 = grid[y1 * cols + x0];
  const h11 = grid[y1 * cols + x1];

  const h0 = h00 * (1 - tx) + h10 * tx;
  const h1 = h01 * (1 - tx) + h11 * tx;
  return h0 * (1 - ty) + h1 * ty;
}

/**
 * Sample NGF elevation at an absolute Lambert-93 coordinate inside a TileData.
 */
export function sampleTileElevationLambert(
  tile: TileData,
  lambertX: number,
  lambertY: number,
): number {
  const half = tile.tileSize / 2;
  const minX = tile.centerX - half;
  const maxY = tile.centerZ + half;

  const u = (lambertX - minX) / tile.tileSize;
  const v = (maxY - lambertY) / tile.tileSize;

  return sampleHeightBilinear(tile.elevations, tile.cols, tile.rows, u, v);
}
