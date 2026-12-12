import { fromArrayBuffer } from 'geotiff';
import { sampleTileElevationLambert } from './heightSampler';
import type { BuildingCategory, BuildingFeature, TileData } from '../types/tiles';

const IGN_WMS_R = 'https://data.geopf.fr/wms-r';
const IGN_WFS = 'https://data.geopf.fr/wfs/ows';
const MNT_LAYER = 'IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93';
const MNT_RES = 32;

function polygonArea(ring: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area) / 2;
}

function polygonCentroid(ring: [number, number][]): [number, number] {
  let sx = 0;
  let sy = 0;
  for (const [x, y] of ring) {
    sx += x;
    sy += y;
  }
  const n = ring.length || 1;
  return [sx / n, sy / n];
}

function pointInRing(px: number, py: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function classifyBdTopoUsage(usage1?: unknown, nature?: unknown): BuildingCategory {
  const u = typeof usage1 === 'string' ? usage1.toLowerCase() : '';
  const n = typeof nature === 'string' ? nature.toLowerCase() : '';
  if (
    u.includes('public') ||
    u.includes('religieux') ||
    u.includes('enseignement') ||
    u.includes('santé') ||
    n.includes('église') ||
    n.includes('mairie')
  ) {
    return 'erp';
  }
  if (u.includes('commercial') || u.includes('industriel') || u.includes('tertiaire')) {
    return 'commercial';
  }
  return 'residential';
}

async function fetchIgnMntGrid(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  fallbackElev: number,
): Promise<number[]> {
  const params = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: MNT_LAYER,
    FORMAT: 'image/geotiff',
    STYLES: '',
    CRS: 'EPSG:2154',
    BBOX: `${minX},${minY},${maxX},${maxY}`,
    WIDTH: String(MNT_RES),
    HEIGHT: String(MNT_RES),
  });

  const res = await fetch(`${IGN_WMS_R}?${params.toString()}`);
  if (!res.ok) throw new Error(`IGN WMS-R MNT error ${res.status}`);
  const buffer = await res.arrayBuffer();
  const tiff = await fromArrayBuffer(buffer);
  const image = await tiff.getImage();
  const rasters = await image.readRasters();
  const band = rasters[0] as ArrayLike<number>;

  const elevations = new Array<number>(MNT_RES * MNT_RES);
  for (let i = 0; i < elevations.length; i++) {
    const val = band[i];
    elevations[i] = Number.isFinite(val) && val > -100 && val < 5000 ? Number(val.toFixed(2)) : fallbackElev;
  }
  return elevations;
}

interface GeoJsonFeatureCollection {
  features?: Array<{
    id?: string;
    geometry?: {
      type: string;
      coordinates: unknown;
    };
    properties?: Record<string, unknown>;
  }>;
}

async function fetchWfsGeoJson(
  typeNames: string,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): Promise<GeoJsonFeatureCollection> {
  const params = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames,
    outputFormat: 'application/json',
    srsName: 'EPSG:2154',
    bbox: `${minX},${minY},${maxX},${maxY},EPSG:2154`,
    count: '500',
  });
  const res = await fetch(`${IGN_WFS}?${params.toString()}`);
  if (!res.ok) throw new Error(`IGN WFS ${typeNames} error ${res.status}`);
  return res.json();
}

/**
 * Fetch MNT (WMS-R GeoTIFF) + BD TOPO buildings & hydro (WFS GeoJSON)
 * for any 250m tile in France and assemble a standard TileData.
 */
export async function fetchIgn3DTile(
  ix: number,
  iz: number,
  centerX: number,
  centerZ: number,
  tileSize: number,
  riverBaseElevation: number,
): Promise<TileData> {
  const half = tileSize / 2;
  const minX = centerX - half;
  const maxX = centerX + half;
  const minY = centerZ - half;
  const maxY = centerZ + half;

  const [elevations, buildingsFc, hydroFc] = await Promise.all([
    fetchIgnMntGrid(minX, minY, maxX, maxY, riverBaseElevation),
    fetchWfsGeoJson('BDTOPO_V3:batiment', minX, minY, maxX, maxY),
    fetchWfsGeoJson('BDTOPO_V3:surface_hydrographique', minX, minY, maxX, maxY).catch(
      () => ({ features: [] }) as GeoJsonFeatureCollection,
    ),
  ]);

  // Extract hydro outer rings to build riverMask
  const hydroRings: number[][][] = [];
  for (const f of hydroFc.features ?? []) {
    if (!f.geometry) continue;
    if (f.geometry.type === 'Polygon') {
      const coords = f.geometry.coordinates as number[][][];
      if (coords[0]) hydroRings.push(coords[0]);
    } else if (f.geometry.type === 'MultiPolygon') {
      const polys = f.geometry.coordinates as number[][][][];
      for (const poly of polys) {
        if (poly[0]) hydroRings.push(poly[0]);
      }
    }
  }

  const riverMask = new Array<number>(MNT_RES * MNT_RES).fill(0);
  if (hydroRings.length > 0) {
    for (let r = 0; r < MNT_RES; r++) {
      const v = r / (MNT_RES - 1);
      const ly = maxY - v * tileSize;
      for (let c = 0; c < MNT_RES; c++) {
        const u = c / (MNT_RES - 1);
        const lx = minX + u * tileSize;
        if (hydroRings.some((ring) => pointInRing(lx, ly, ring))) {
          riverMask[r * MNT_RES + c] = 1;
        }
      }
    }
  }

  const tileDraft: TileData = {
    id: `tile_${ix}_${iz}`,
    ix,
    iz,
    centerX,
    centerZ,
    tileSize,
    cols: MNT_RES,
    rows: MNT_RES,
    elevations,
    riverMask,
    buildings: [],
  };

  const buildings: BuildingFeature[] = [];
  for (const f of buildingsFc.features ?? []) {
    if (!f.geometry) continue;
    const polygons: number[][][][] = [];
    if (f.geometry.type === 'Polygon') {
      polygons.push(f.geometry.coordinates as number[][][]);
    } else if (f.geometry.type === 'MultiPolygon') {
      polygons.push(...(f.geometry.coordinates as number[][][][]));
    }

    for (const polyRings of polygons) {
      if (!polyRings[0]) continue;
      const toRing = (raw: number[][]): [number, number][] => {
        const ring: [number, number][] = raw.map((pt) => [
          Number(pt[0].toFixed(2)),
          Number(pt[1].toFixed(2)),
        ]);
        if (
          ring.length > 1 &&
          ring[0][0] === ring[ring.length - 1][0] &&
          ring[0][1] === ring[ring.length - 1][1]
        ) {
          ring.pop();
        }
        return ring;
      };

      const ring = toRing(polyRings[0]);
      if (ring.length < 3) continue;

      const holes = polyRings
        .slice(1)
        .map(toRing)
        .filter((h) => h.length >= 3);

      const [cx, cy] = polygonCentroid(ring);
      // Avoid duplicating buildings across tile borders: assign by centroid
      if (cx < minX || cx >= maxX || cy < minY || cy >= maxY) continue;

      const areaM2 = polygonArea(ring);
      if (areaM2 < 10) continue;

      const props = f.properties ?? {};
      const levels =
        typeof props.nombre_d_etages === 'number' && props.nombre_d_etages > 0
          ? Math.round(props.nombre_d_etages)
          : 4;
      const height =
        typeof props.hauteur === 'number' && props.hauteur > 1
          ? props.hauteur
          : Math.max(4, levels * 3.1);
      const baseElevation =
        typeof props.altitude_minimale_sol === 'number'
          ? props.altitude_minimale_sol
          : sampleTileElevationLambert(tileDraft, cx, cy);
      const dwellingsCount =
        typeof props.nombre_de_logements === 'number' && props.nombre_de_logements > 0
          ? props.nombre_de_logements
          : undefined;

      buildings.push({
        id: String(props.cleabs ?? f.id ?? `bdt_${buildings.length}`),
        footprint: ring,
        holes: holes.length > 0 ? holes : undefined,
        baseElevation: Number(baseElevation.toFixed(2)),
        height: Number(height.toFixed(1)),
        levels,
        areaM2: Number(areaM2.toFixed(1)),
        category: classifyBdTopoUsage(props.usage_1, props.nature),
        dwellingsCount,
      });
    }
  }

  tileDraft.buildings = buildings;
  return tileDraft;
}
