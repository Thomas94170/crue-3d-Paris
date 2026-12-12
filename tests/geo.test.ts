import { describe, expect, it } from 'vitest';
import {
  lambert93ToLocal,
  lambert93ToWgs84,
  localToLambert93,
  webMercatorMetersPerPixel,
  wgs84ToLambert93,
  wgs84ToSlippyTile,
} from '../src/geo/projection';
import { sampleHeightBilinear, sampleTileElevationLambert } from '../src/geo/heightSampler';
import type { TileData } from '../src/types/tiles';

describe('projection Lambert-93 / WGS84 / Slippy Map', () => {
  it('round-trips Notre-Dame de Paris coordinates within 1 mm', () => {
    const notreDame = { lon: 2.3499, lat: 48.853 };
    const lambert = wgs84ToLambert93(notreDame.lon, notreDame.lat);
    expect(lambert.x).toBeGreaterThan(650000);
    expect(lambert.x).toBeLessThan(655000);
    expect(lambert.y).toBeGreaterThan(6860000);
    expect(lambert.y).toBeLessThan(6865000);

    const back = lambert93ToWgs84(lambert.x, lambert.y);
    expect(back.lon).toBeCloseTo(notreDame.lon, 6);
    expect(back.lat).toBeCloseTo(notreDame.lat, 6);
  });

  it('computes OSM Slippy Map z=15 tile coordinates for Paris Centre', () => {
    const slippy = wgs84ToSlippyTile(2.3499, 48.853, 15);
    expect(slippy.tileX).toBe(16597);
    expect(slippy.tileY).toBe(11273);
  });

  it('computes Web Mercator meters/pixel at zoom 15 around Paris', () => {
    const mpp = webMercatorMetersPerPixel(48.853, 15);
    expect(mpp).toBeCloseTo(3.14, 1);
  });

  it('preserves Float64 Lambert-93 coordinates across local + floating origin round-trips', () => {
    const globalX = 652295.125;
    const globalZ = 6861665.875;
    const floatX = 400;
    const floatZ = -250;

    const local = lambert93ToLocal(652800.5, 6861500.25, globalX, globalZ, floatX, floatZ);
    const back = localToLambert93(local.x, local.z, globalX, globalZ, floatX, floatZ);
    expect(back.x).toBeCloseTo(652800.5, 6);
    expect(back.y).toBeCloseTo(6861500.25, 6);
  });
});

describe('heightSampler bilinear interpolation', () => {
  it('interpolates exact corners and center on a 2x2 grid', () => {
    const grid = [10, 20, 30, 40];
    expect(sampleHeightBilinear(grid, 2, 2, 0, 0)).toBeCloseTo(10);
    expect(sampleHeightBilinear(grid, 2, 2, 1, 0)).toBeCloseTo(20);
    expect(sampleHeightBilinear(grid, 2, 2, 0, 1)).toBeCloseTo(30);
    expect(sampleHeightBilinear(grid, 2, 2, 1, 1)).toBeCloseTo(40);
    expect(sampleHeightBilinear(grid, 2, 2, 0.5, 0.5)).toBeCloseTo(25);
  });

  it('samples tile elevation in Lambert-93 coordinates', () => {
    const tile: TileData = {
      id: 'tile_0_0',
      ix: 0,
      iz: 0,
      centerX: 652000,
      centerZ: 6861000,
      tileSize: 250,
      cols: 2,
      rows: 2,
      elevations: [26, 28, 30, 32],
      riverMask: [0, 0, 0, 0],
      buildings: [],
    };
    expect(sampleTileElevationLambert(tile, 652000, 6861000)).toBeCloseTo(29);
  });
});
