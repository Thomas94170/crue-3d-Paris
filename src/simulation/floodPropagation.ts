import type { BuildingFeature, TileData } from '../types/tiles';

export interface FloodGrid {
  minIx: number;
  minIz: number;
  maxIx: number;
  maxIz: number;
  tileSize: number;
  tileCols: number;
  tileRows: number;
  totalCols: number;
  totalRows: number;
  originX: number;
  originZ: number;
  floodedCells: Uint8Array;
}

/**
 * Compute connected flood propagation (2D BFS) across all currently loaded tiles,
 * seeded from the Seine riverbed cells (`riverMask === 1`).
 * Isolated basins behind higher embankments remain dry.
 */
export function computeConnectedFloodGrid(
  tiles: TileData[],
  waterLevelNgf: number,
  globalOriginX: number,
  globalOriginZ: number,
): FloodGrid | null {
  if (tiles.length === 0) return null;

  let minIx = Infinity;
  let maxIx = -Infinity;
  let minIz = Infinity;
  let maxIz = -Infinity;

  for (const t of tiles) {
    if (t.ix < minIx) minIx = t.ix;
    if (t.ix > maxIx) maxIx = t.ix;
    if (t.iz < minIz) minIz = t.iz;
    if (t.iz > maxIz) maxIz = t.iz;
  }

  const tileCols = tiles[0].cols;
  const tileRows = tiles[0].rows;
  const tileSize = tiles[0].tileSize;
  const totalCols = (maxIx - minIx + 1) * tileCols;
  const totalRows = (maxIz - minIz + 1) * tileRows;
  const totalCells = totalCols * totalRows;

  const elevations = new Float32Array(totalCells).fill(Infinity);
  const floodedCells = new Uint8Array(totalCells);
  const queue = new Int32Array(totalCells);
  let head = 0;
  let tail = 0;

  for (const tile of tiles) {
    const baseCol = (tile.ix - minIx) * tileCols;
    const baseRow = (tile.iz - minIz) * tileRows;

    for (let r = 0; r < tileRows; r++) {
      const globalRow = baseRow + r;
      for (let c = 0; c < tileCols; c++) {
        const globalCol = baseCol + c;
        const localIdx = r * tileCols + c;
        const globalIdx = globalRow * totalCols + globalCol;

        const elev = tile.elevations[localIdx];
        elevations[globalIdx] = elev;

        if (tile.riverMask[localIdx] === 1 && elev <= waterLevelNgf) {
          floodedCells[globalIdx] = 1;
          queue[tail++] = globalIdx;
        }
      }
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const row = Math.floor(idx / totalCols);
    const col = idx - row * totalCols;

    // 4-connected neighbors
    if (col > 0) {
      const nIdx = idx - 1;
      if (floodedCells[nIdx] === 0 && elevations[nIdx] <= waterLevelNgf) {
        floodedCells[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (col < totalCols - 1) {
      const nIdx = idx + 1;
      if (floodedCells[nIdx] === 0 && elevations[nIdx] <= waterLevelNgf) {
        floodedCells[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (row > 0) {
      const nIdx = idx - totalCols;
      if (floodedCells[nIdx] === 0 && elevations[nIdx] <= waterLevelNgf) {
        floodedCells[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (row < totalRows - 1) {
      const nIdx = idx + totalCols;
      if (floodedCells[nIdx] === 0 && elevations[nIdx] <= waterLevelNgf) {
        floodedCells[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  return {
    minIx,
    minIz,
    maxIx,
    maxIz,
    tileSize,
    tileCols,
    tileRows,
    totalCols,
    totalRows,
    originX: globalOriginX,
    originZ: globalOriginZ,
    floodedCells,
  };
}

export function buildingCentroid(building: BuildingFeature): [number, number] {
  let sx = 0;
  let sy = 0;
  for (const [x, y] of building.footprint) {
    sx += x;
    sy += y;
  }
  const n = building.footprint.length || 1;
  return [sx / n, sy / n];
}

/**
 * Check whether a Lambert-93 coordinate lies inside a connected flooded cell.
 */
export function isLambertPointFlooded(
  grid: FloodGrid,
  lambertX: number,
  lambertY: number,
): boolean {
  const half = grid.tileSize / 2;
  const gridMinX = grid.originX + grid.minIx * grid.tileSize - half;
  const gridMaxY = grid.originZ - grid.minIz * grid.tileSize + half;

  const fx = (lambertX - gridMinX) / grid.tileSize;
  const fy = (gridMaxY - lambertY) / grid.tileSize;

  const ixOffset = Math.floor(fx);
  const izOffset = Math.floor(fy);

  const localU = fx - ixOffset;
  const localV = fy - izOffset;

  const col = ixOffset * grid.tileCols + Math.round(localU * (grid.tileCols - 1));
  const row = izOffset * grid.tileRows + Math.round(localV * (grid.tileRows - 1));

  if (col < 0 || col >= grid.totalCols || row < 0 || row >= grid.totalRows) {
    return false;
  }
  return grid.floodedCells[row * grid.totalCols + col] === 1;
}
