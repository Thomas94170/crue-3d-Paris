import fs from 'node:fs';
import path from 'node:path';
import proj4 from 'proj4';

const LAMBERT93_PROJ =
  '+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs';
proj4.defs('EPSG:2154', LAMBERT93_PROJ);

const CENTER_LON = 2.3499;
const CENTER_LAT = 48.8530;
const [ORIGIN_X, ORIGIN_Y_LAMBERT] = proj4('WGS84', 'EPSG:2154', [CENTER_LON, CENTER_LAT]);

const TILE_SIZE = 250;
const GRID_HALF = 2; // 5x5 grid => ix, iz in [-2..2] => 1.25km x 1.25km
const MNT_RES = 32; // 32x32 samples per 250m tile
const RIVER_BASE_NGF = 26.5;

const OUT_DIR = path.resolve(process.cwd(), 'public', 'tiles');

/**
 * Evaluate Seine river distance & Paris Centre topographic elevation (NGF meters).
 * Models the Seine splitting around Île de la Cité & Île Saint-Louis, low/high quays,
 * and rising slopes toward Montagne Sainte-Geneviève (South) and Marais/Châtelet (North).
 */
function evaluateParisTopography(lx, ly) {
  const dx = lx - ORIGIN_X;
  const dy = ly - ORIGIN_Y_LAMBERT; // +North, -South

  // Main Seine axis running WNW -> ESE through Paris Centre
  const riverCenterY = -0.18 * dx + 25 * Math.sin(dx / 380);
  const distToAxis = Math.abs(dy - riverCenterY);

  // Île de la Cité & Île Saint-Louis split the river around dx in [-360..420]
  const inIslandBand = dx > -360 && dx < 460;
  const islandWidth = inIslandBand ? 68 * Math.exp(-Math.pow((dx - 20) / 360, 2)) : 0;

  let isRiver = false;
  let distToWater = 0;

  if (islandWidth > 12) {
    // North arm & South arm around the islands
    const armOffset = islandWidth + 32;
    const dNorthArm = Math.abs(dy - (riverCenterY + armOffset));
    const dSouthArm = Math.abs(dy - (riverCenterY - armOffset));
    const dIslandCore = Math.abs(dy - riverCenterY);

    if (dNorthArm < 28 || dSouthArm < 28) {
      isRiver = true;
      distToWater = 0;
    } else if (dIslandCore < islandWidth) {
      // On Île de la Cité / Île Saint-Louis
      distToWater = Math.min(dNorthArm - 28, dSouthArm - 28);
    } else {
      distToWater = Math.min(dNorthArm - 28, dSouthArm - 28);
    }
  } else {
    if (distToAxis < 62) {
      isRiver = true;
      distToWater = 0;
    } else {
      distToWater = distToAxis - 62;
    }
  }

  if (isRiver) {
    return { elevation: RIVER_BASE_NGF - 1.2, isRiver: true };
  }

  // Bank / quay profile: low quays (27.4 - 28.8m) then embankment wall (31m+), then urban slope
  let elevation = RIVER_BASE_NGF + 0.85;
  if (distToWater < 22) {
    // Lower quay (voies sur berges)
    elevation = RIVER_BASE_NGF + 0.8 + (distToWater / 22) * 1.4;
  } else if (distToWater < 40) {
    // Quay wall / embankment transition
    elevation = RIVER_BASE_NGF + 2.2 + ((distToWater - 22) / 18) * 2.5;
  } else {
    // Urban plateau + south hill (Montagne Sainte-Geneviève) + north Marais gentle rise
    const plateauBase = RIVER_BASE_NGF + 4.7;
    const southHill = dy < -140 ? Math.pow((-dy - 140) / 140, 1.35) * 3.8 : 0;
    const northRise = dy > 180 ? ((dy - 180) / 300) * 2.4 : 0;
    const microRelief =
      0.45 * Math.sin(dx / 110) * Math.cos(dy / 95) + 0.25 * Math.sin((dx + dy) / 65);
    elevation = plateauBase + southHill + northRise + microRelief;

    // Island core sits lower (~29.2m - 30.8m)
    if (islandWidth > 12 && Math.abs(dy - riverCenterY) < islandWidth) {
      elevation = RIVER_BASE_NGF + 2.6 + (distToWater / islandWidth) * 1.8 + microRelief * 0.4;
    }

    // Protected low-lying basin behind North-East embankment (tests connected flood vs bathtub)
    const basinDist = Math.hypot(dx - 310, dy - 260);
    if (basinDist < 95) {
      const factor = 1 - basinDist / 95;
      elevation -= factor * 3.6;
    }
  }

  return { elevation: Number(elevation.toFixed(2)), isRiver: false };
}

function sampleElevationFromTopography(lx, ly) {
  return evaluateParisTopography(lx, ly).elevation;
}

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
  return [sx / ring.length, sy / ring.length];
}

function classifyBuilding(tags = {}) {
  const amenity = tags.amenity || '';
  const building = tags.building || '';
  if (
    ['hospital', 'school', 'university', 'townhall', 'police', 'fire_station', 'courthouse', 'theatre', 'library'].includes(
      amenity,
    ) ||
    ['cathedral', 'church', 'civic', 'public', 'hospital', 'school'].includes(building)
  ) {
    return 'erp';
  }
  if (['commercial', 'retail', 'office', 'hotel'].includes(building) || tags.shop) {
    return 'commercial';
  }
  return 'residential';
}

async function fetchOsmBuildings(minLon, minLat, maxLon, maxLat) {
  const query = `[out:json][timeout:20];(way["building"](${minLat},${minLon},${maxLat},${maxLon}););out body;>;out skel qt;`;
  const url = 'https://overpass-api.de/api/interpreter';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const nodes = new Map();
    for (const el of data.elements) {
      if (el.type === 'node') {
        nodes.set(el.id, [el.lon, el.lat]);
      }
    }

    const buildings = [];
    for (const el of data.elements) {
      if (el.type !== 'way' || !Array.isArray(el.nodes) || el.nodes.length < 4) continue;
      const ring = [];
      for (const nid of el.nodes) {
        const ll = nodes.get(nid);
        if (!ll) continue;
        const [lx, ly] = proj4('WGS84', 'EPSG:2154', ll);
        ring.push([Number(lx.toFixed(2)), Number(ly.toFixed(2))]);
      }
      if (ring.length < 4) continue;
      // Remove duplicate closing point for THREE.Shape
      if (ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) {
        ring.pop();
      }
      if (ring.length < 3) continue;

      const areaM2 = polygonArea(ring);
      if (areaM2 < 20 || areaM2 > 40000) continue;

      const [cx, cy] = polygonCentroid(ring);
      const topo = evaluateParisTopography(cx, cy);
      if (topo.isRiver) continue;

      const tags = el.tags || {};
      const parsedLevels = parseFloat(tags['building:levels']);
      const levels = Number.isFinite(parsedLevels) && parsedLevels > 0 ? Math.round(parsedLevels) : 5;
      const parsedHeight = parseFloat(tags.height);
      const height =
        Number.isFinite(parsedHeight) && parsedHeight > 2 ? parsedHeight : Math.max(4, levels * 3.1);

      buildings.push({
        id: `osm_${el.id}`,
        footprint: ring,
        baseElevation: topo.elevation,
        height: Number(height.toFixed(1)),
        levels,
        areaM2: Number(areaM2.toFixed(1)),
        category: classifyBuilding(tags),
        name: tags.name || undefined,
        cx,
        cy,
      });
    }
    return buildings;
  } catch (err) {
    clearTimeout(timer);
    console.warn(`Overpass indisponible (${err.message}), génération de îlots parisiens synthétiques.`);
    return null;
  }
}

function generateSyntheticParisBuildings(minX, minY, maxX, maxY) {
  const buildings = [];
  let seq = 1;
  const step = 42;
  for (let x = minX + 18; x < maxX - 18; x += step) {
    for (let y = minY + 18; y < maxY - 18; y += step) {
      const jitterX = Math.sin(x * 0.13 + y * 0.07) * 5;
      const jitterY = Math.cos(x * 0.09 - y * 0.11) * 5;
      const cx = x + jitterX;
      const cy = y + jitterY;

      const topo = evaluateParisTopography(cx, cy);
      if (topo.isRiver) continue;

      const w = 14 + (Math.abs(Math.sin(x * 0.31)) * 14);
      const h = 12 + (Math.abs(Math.cos(y * 0.27)) * 12);
      const ring = [
        [Number((cx - w / 2).toFixed(2)), Number((cy - h / 2).toFixed(2))],
        [Number((cx + w / 2).toFixed(2)), Number((cy - h / 2).toFixed(2))],
        [Number((cx + w / 2).toFixed(2)), Number((cy + h / 2).toFixed(2))],
        [Number((cx - w / 2).toFixed(2)), Number((cy + h / 2).toFixed(2))],
      ];
      const levels = 4 + (seq % 4);
      const isErp = seq % 19 === 0;
      buildings.push({
        id: `syn_${seq++}`,
        footprint: ring,
        baseElevation: topo.elevation,
        height: Number((levels * 3.1).toFixed(1)),
        levels,
        areaM2: Number((w * h).toFixed(1)),
        category: isErp ? 'erp' : seq % 4 === 0 ? 'commercial' : 'residential',
        name: isErp ? `Équipement public #${seq}` : undefined,
        cx,
        cy,
      });
    }
  }
  return buildings;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const halfSpan = (GRID_HALF + 0.5) * TILE_SIZE;
  const minX = ORIGIN_X - halfSpan;
  const maxX = ORIGIN_X + halfSpan;
  const minY = ORIGIN_Y_LAMBERT - halfSpan;
  const maxY = ORIGIN_Y_LAMBERT + halfSpan;

  const [minLon, minLat] = proj4('EPSG:2154', 'WGS84', [minX, minY]);
  const [maxLon, maxLat] = proj4('EPSG:2154', 'WGS84', [maxX, maxY]);

  console.log('Récupération des bâtiments Paris Centre (Overpass OSM)...');
  let allBuildings = await fetchOsmBuildings(minLon, minLat, maxLon, maxLat);
  if (!allBuildings || allBuildings.length < 50) {
    allBuildings = generateSyntheticParisBuildings(minX, minY, maxX, maxY);
  }
  console.log(`Total bâtiments retenus : ${allBuildings.length}`);

  const manifestTiles = [];

  for (let iz = -GRID_HALF; iz <= GRID_HALF; iz++) {
    for (let ix = -GRID_HALF; ix <= GRID_HALF; ix++) {
      const id = `tile_${ix}_${iz}`;
      const centerX = Number((ORIGIN_X + ix * TILE_SIZE).toFixed(2));
      // iz > 0 => South in Three.js (+Z), so Lambert Y decreases
      const centerZ = Number((ORIGIN_Y_LAMBERT - iz * TILE_SIZE).toFixed(2));

      const elevations = [];
      const riverMask = [];
      const tileMinX = centerX - TILE_SIZE / 2;
      const tileMaxY = centerZ + TILE_SIZE / 2;

      for (let r = 0; r < MNT_RES; r++) {
        const v = r / (MNT_RES - 1);
        const ly = tileMaxY - v * TILE_SIZE;
        for (let c = 0; c < MNT_RES; c++) {
          const u = c / (MNT_RES - 1);
          const lx = tileMinX + u * TILE_SIZE;
          const topo = evaluateParisTopography(lx, ly);
          elevations.push(topo.elevation);
          riverMask.push(topo.isRiver ? 1 : 0);
        }
      }

      const tileHalf = TILE_SIZE / 2;
      const tileBuildings = allBuildings
        .filter(
          (b) =>
            b.cx >= centerX - tileHalf &&
            b.cx < centerX + tileHalf &&
            b.cy >= centerZ - tileHalf &&
            b.cy < centerZ + tileHalf,
        )
        .map(({ cx, cy, ...rest }) => rest);

      const tileData = {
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
        buildings: tileBuildings,
      };

      const fileName = `${id}.json`;
      fs.writeFileSync(path.join(OUT_DIR, fileName), JSON.stringify(tileData));

      manifestTiles.push({
        id,
        ix,
        iz,
        centerX,
        centerZ,
        file: `/tiles/${fileName}`,
        pointCount: MNT_RES * MNT_RES,
        buildingCount: tileBuildings.length,
      });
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
  console.log(`Manifest et ${manifestTiles.length} tuiles générés dans ${OUT_DIR}`);
}

main();
