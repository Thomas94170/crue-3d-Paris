import { describe, expect, it } from 'vitest';
import {
  computeConnectedFloodGrid,
  isLambertPointFlooded,
} from '../src/simulation/floodPropagation';
import type { TileData } from '../src/types/tiles';

describe('connected flood propagation (2D BFS)', () => {
  it('floods connected low-lying land but keeps an isolated basin behind a dike dry', () => {
    // 5x1 grid (cols=5, rows=1):
    // col 0: river (25.5m)
    // col 1: low quay (28.0m) -> connected to river when water = 29.0m
    // col 2: embankment/dike (31.0m) -> blocks propagation at 29.0m
    // col 3: isolated basin (27.0m) -> below 29.0m, but behind dike!
    // col 4: high plateau (34.0m)
    const tile: TileData = {
      id: 'tile_0_0',
      ix: 0,
      iz: 0,
      centerX: 652000,
      centerZ: 6861000,
      tileSize: 250,
      cols: 5,
      rows: 1,
      elevations: [25.5, 28.0, 31.0, 27.0, 34.0],
      riverMask: [1, 0, 0, 0, 0],
      buildings: [],
    };

    const grid = computeConnectedFloodGrid([tile], 29.0, 652000, 6861000)!;
    expect(grid.floodedCells[0]).toBe(1); // river
    expect(grid.floodedCells[1]).toBe(1); // connected quay
    expect(grid.floodedCells[2]).toBe(0); // dike
    expect(grid.floodedCells[3]).toBe(0); // isolated basin stays DRY!
    expect(grid.floodedCells[4]).toBe(0); // plateau

    // When water overtops the dike at 31.5m, the basin floods
    const overtopGrid = computeConnectedFloodGrid([tile], 31.5, 652000, 6861000)!;
    expect(overtopGrid.floodedCells[3]).toBe(1);

    // Coordinate lookup check on quay (col 1 => x = 652000 - 125 + 62.5 = 651937.5)
    expect(isLambertPointFlooded(grid, 651937.5, 6861000)).toBe(true);
    // Isolated basin (col 3 => x = 652000 + 62.5 = 652062.5)
    expect(isLambertPointFlooded(grid, 652062.5, 6861000)).toBe(false);
  });
});
