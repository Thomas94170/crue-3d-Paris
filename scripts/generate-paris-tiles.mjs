import fs from 'node:fs';
import path from 'node:path';
import proj4 from 'proj4';
import { fromArrayBuffer } from 'geotiff';

const LAMBERT93_PROJ =
  '+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs';
proj4.defs('EPSG:2154', LAMBERT93_PROJ);

const CENTER_LON = 2.3499;
const CENTER_LAT = 48.8530;
const [ORIGIN_X, ORIGIN_Y_LAMBERT] = proj4('WGS84', 'EPSG:2154', [CENTER_LON, CENTER_LAT]);

const TILE_SIZE = 250;
const GRID_HALF = 2; // 5x5 grid => ix, iz in [-2..2]
const MNT_RES = 32;
const RIVER_BASE_NGF = 26.8;

const IGN_WMS_R = 'https://data.geopf.fr/wms-r';
const IGN_WFS = 'https://data.geopf.fr/wfs/ows';
const MNT_LAYER = 'IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93';

const OUT_DIR = path.resolve(process.cwd(), 'public', 'tiles');

function polygonArea(ring) {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area) / 2;
}

function polygonCentroid(ring) {
  let sx = 0;
  let sy = 0;
  for (const [x, y] of ring) {
    sx += x;
    sy += y;
  }
  return [sx / (ring.length || 1), sy / (ring.length || 1)];
}

function pointInRing(px, py, ring) {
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

function sampleElevationBilinear(elevations, minX, maxY, tileSize, lx, ly) {
  const u = Math.max(0, Math.min(1, (lx - minX) / tileSize));
  const v = Math.max(0, Math.min(1, (maxY - ly) / tileSize));
  const fx = u * (MNT_RES - 1);
  const fy = v * (MNT_RES - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(MNT_RES - 1, x0 + 1);
  const y1 = Math.min(MNT_RES - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const h00 = elevations[y0 * MNT_RES + x0];
  const h10 = elevations[y0 * MNT_RES + x1];
  const h01 = elevations[y1 * MNT_RES + x0];
  const h11 = elevations[y1 * MNT_RES + x1];
  return (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
}

function classifyBdTopoUsage(usage1, nature) {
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

async function fetchWithTimeout(url, timeoutMs = 30000, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok || attempt === retries) return res;
    } catch (err) {
      if (attempt === retries) throw err;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
}

async function fetchIgnMnt(minX, minY, maxX, maxY) {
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
  const res = await fetchWithTimeout(`${IGN_WMS_R}?${params.toString()}`, 15000);
  if (!res.ok) throw new Error(`IGN WMS-R MNT error ${res.status}`);
  const buffer = await res.arrayBuffer();
  const tiff = await fromArrayBuffer(buffer);
  const image = await tiff.getImage();
  const rasters = await image.readRasters();
  const band = rasters[0];
  const elevations = new Array(MNT_RES * MNT_RES);
  for (let i = 0; i < elevations.length; i++) {
    const val = band[i];
    elevations[i] = Number.isFinite(val) && val > -100 && val < 5000 ? Number(val.toFixed(2)) : RIVER_BASE_NGF;
  }
  return elevations;
}

async function fetchWfs(typeNames, minX, minY, maxX, maxY) {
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
  const res = await fetchWithTimeout(`${IGN_WFS}?${params.toString()}`, 15000);
  if (!res.ok) throw new Error(`IGN WFS ${typeNames} error ${res.status}`);
  return res.json();
}

async function buildTileFromIgn(ix, iz, hydroRings) {
  const id = `tile_${ix}_${iz}`;
  const centerX = Number((ORIGIN_X + ix * TILE_SIZE).toFixed(2));
  const centerZ = Number((ORIGIN_Y_LAMBERT - iz * TILE_SIZE).toFixed(2));
  const half = TILE_SIZE / 2;
  const minX = centerX - half;
  const maxX = centerX + half;
  const minY = centerZ - half;
  const maxY = centerZ + half;

  const [elevations, buildingsFc] = await Promise.all([
    fetchIgnMnt(minX, minY, maxX, maxY),
    fetchWfs('BDTOPO_V3:batiment', minX, minY, maxX, maxY),
  ]);

  const riverMask = new Array(MNT_RES * MNT_RES).fill(0);
  for (let r = 0; r < MNT_RES; r++) {
    const v = r / (MNT_RES - 1);
    const ly = maxY - v * TILE_SIZE;
    for (let c = 0; c < MNT_RES; c++) {
      const u = c / (MNT_RES - 1);
      const lx = minX + u * TILE_SIZE;
      const idx = r * MNT_RES + c;
      if (
        (hydroRings.length > 0 && hydroRings.some((ring) => pointInRing(lx, ly, ring))) ||
        elevations[idx] <= RIVER_BASE_NGF
      ) {
        riverMask[idx] = 1;
      }
    }
  }

  const buildings = [];
  for (const f of buildingsFc.features ?? []) {
    if (!f.geometry) continue;
    const polygons = [];
    if (f.geometry.type === 'Polygon') {
      polygons.push(f.geometry.coordinates);
    } else if (f.geometry.type === 'MultiPolygon') {
      polygons.push(...f.geometry.coordinates);
    }

    for (const polyRings of polygons) {
      if (!polyRings[0]) continue;
      const toRing = (raw) => {
        const ring = raw.map((pt) => [Number(pt[0].toFixed(2)), Number(pt[1].toFixed(2))]);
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
      const holes = polyRings.slice(1).map(toRing).filter((h) => h.length >= 3);

      const [cx, cy] = polygonCentroid(ring);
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
          : sampleElevationBilinear(elevations, minX, maxY, TILE_SIZE, cx, cy);
      const dwellingsCount =
        typeof props.nombre_de_logements === 'number' && props.nombre_de_logements > 0
          ? props.nombre_de_logements
          : undefined;

      buildings.push({
        id: String(props.cleabs ?? f.id ?? `bdt_${buildings.length}`),
        footprint: ring,
        ...(holes.length > 0 ? { holes } : {}),
        baseElevation: Number(baseElevation.toFixed(2)),
        height: Number(height.toFixed(1)),
        levels,
        areaM2: Number(areaM2.toFixed(1)),
        category: classifyBdTopoUsage(props.usage_1, props.nature),
        ...(dwellingsCount !== undefined ? { dwellingsCount } : {}),
      });
    }
  }

  return {
    id,
    ix,
    iz,
    centerX,
    centerZ,
    tileSize: TILE_SIZE,
    cols: MNT_RES,
    rows: MNT_RES,
    elevations,
    riverMask,
    buildings,
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const manifestTiles = [];
  let totalBuildings = 0;

  const halfSpan = (GRID_HALF + 0.5) * TILE_SIZE;
  console.log('Téléchargement hydrographie BD TOPO (Seine)...');
  const hydroFc = await fetchWfs(
    'BDTOPO_V3:surface_hydrographique',
    ORIGIN_X - halfSpan,
    ORIGIN_Y_LAMBERT - halfSpan,
    ORIGIN_X + halfSpan,
    ORIGIN_Y_LAMBERT + halfSpan,
  ).catch(() => ({ features: [] }));

  const hydroRings = [];
  for (const f of hydroFc.features ?? []) {
    if (!f.geometry) continue;
    if (f.geometry.type === 'Polygon' && f.geometry.coordinates[0]) {
      hydroRings.push(f.geometry.coordinates[0]);
    } else if (f.geometry.type === 'MultiPolygon') {
      for (const poly of f.geometry.coordinates) {
        if (poly[0]) hydroRings.push(poly[0]);
      }
    }
  }

  console.log('Téléchargement des 25 tuiles réelles IGN (MNT + BD TOPO V3) pour Paris Centre...');
  for (let iz = -GRID_HALF; iz <= GRID_HALF; iz++) {
    for (let ix = -GRID_HALF; ix <= GRID_HALF; ix++) {
      const tileData = await buildTileFromIgn(ix, iz, hydroRings);
      const fileName = `${tileData.id}.json`;
      fs.writeFileSync(path.join(OUT_DIR, fileName), JSON.stringify(tileData));
      totalBuildings += tileData.buildings.length;

      manifestTiles.push({
        id: tileData.id,
        ix,
        iz,
        centerX: tileData.centerX,
        centerZ: tileData.centerZ,
        file: `/tiles/${fileName}`,
        pointCount: MNT_RES * MNT_RES,
        buildingCount: tileData.buildings.length,
      });
      console.log(`  ✓ ${tileData.id} : ${tileData.buildings.length} bâtiments BD TOPO`);
    }
  }

  const manifest = {
    globalOriginX: Number(ORIGIN_X.toFixed(2)),
    globalOriginY: RIVER_BASE_NGF,
    globalOriginZ: Number(ORIGIN_Y_LAMBERT.toFixed(2)),
    tileSize: TILE_SIZE,
    gridCols: GRID_HALF * 2 + 1,
    gridRows: GRID_HALF * 2 + 1,
    riverBaseElevation: RIVER_BASE_NGF,
    tiles: manifestTiles,
  };

  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Terminé : 25 tuiles réelles (${totalBuildings} bâtiments BD TOPO) dans ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
