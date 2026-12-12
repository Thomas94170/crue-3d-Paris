export type BuildingCategory = 'residential' | 'erp' | 'commercial' | 'other';

export interface BuildingFeature {
  id: string;
  /** Outer polygon ring in Lambert-93 meters: [x, y][] */
  footprint: [number, number][];
  /** Optional interior courtyard rings in Lambert-93 meters */
  holes?: [number, number][][];
  /** Ground elevation (NGF meters) sampled from MNT */
  baseElevation: number;
  /** Extrusion height in meters */
  height: number;
  /** Estimated floor count */
  levels: number;
  /** Ground area in m² */
  areaM2: number;
  category: BuildingCategory;
  name?: string;
  /** Real dwelling count from BD TOPO when available */
  dwellingsCount?: number;
}

export interface TileManifestEntry {
  id: string;
  ix: number;
  iz: number;
  /** Tile center in Lambert-93 meters */
  centerX: number;
  centerZ: number;
  file: string;
  pointCount: number;
  buildingCount: number;
}

export interface TileManifest {
  /** Global origin in Lambert-93 (EPSG:2154) and NGF elevation */
  globalOriginX: number;
  globalOriginY: number;
  globalOriginZ: number;
  tileSize: number;
  gridCols: number;
  gridRows: number;
  /** Reference river normal level in NGF meters */
  riverBaseElevation: number;
  tiles: TileManifestEntry[];
}

export interface TileData {
  id: string;
  ix: number;
  iz: number;
  centerX: number;
  centerZ: number;
  tileSize: number;
  cols: number;
  rows: number;
  /** Elevation grid in NGF meters (row-major: row 0 = North, row rows-1 = South) */
  elevations: number[];
  /** Riverbed mask (1 = river cell, 0 = land) aligned with elevations */
  riverMask: number[];
  buildings: BuildingFeature[];
}

export interface TileFootprint {
  id: string;
  ix: number;
  iz: number;
  /** Center in Lambert-93 meters */
  centerX: number;
  centerZ: number;
  tileSize: number;
}

export interface TileStats {
  loadedTiles: number;
  totalPoints: number;
  totalBuildings: number;
  coveredAreaM2: number;
}
