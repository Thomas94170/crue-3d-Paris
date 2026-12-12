import proj4 from 'proj4';

const LAMBERT93_PROJ =
  '+proj=lcc +lat_1=49 +lat_2=44 +lat_0=46.5 +lon_0=3 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs';

proj4.defs('EPSG:2154', LAMBERT93_PROJ);

export interface LonLat {
  lon: number;
  lat: number;
}

export interface LambertCoords {
  x: number;
  y: number;
}

export interface SlippyCoords {
  tileX: number;
  tileY: number;
  /** Fractional tile coordinate (integer + offset within tile) */
  exactX: number;
  exactY: number;
}

/** Convert Lambert-93 (EPSG:2154) meters to WGS84 (lon, lat in degrees). */
export function lambert93ToWgs84(x: number, y: number): LonLat {
  const [lon, lat] = proj4('EPSG:2154', 'WGS84', [x, y]);
  return { lon, lat };
}

/** Convert WGS84 (lon, lat in degrees) to Lambert-93 (EPSG:2154) meters. */
export function wgs84ToLambert93(lon: number, lat: number): LambertCoords {
  const [x, y] = proj4('WGS84', 'EPSG:2154', [lon, lat]);
  return { x, y };
}

/** Convert WGS84 (lon, lat) to OSM Slippy Map tile coordinates at a given zoom. */
export function wgs84ToSlippyTile(lon: number, lat: number, zoom: number): SlippyCoords {
  const n = Math.pow(2, zoom);
  const exactX = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const exactY =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  return {
    tileX: Math.floor(exactX),
    tileY: Math.floor(exactY),
    exactX,
    exactY,
  };
}

/** Web Mercator resolution in meters/pixel at a given latitude and zoom. */
export function webMercatorMetersPerPixel(latDeg: number, zoom: number): number {
  const latRad = (latDeg * Math.PI) / 180;
  return (156543.03392 * Math.cos(latRad)) / Math.pow(2, zoom);
}

/**
 * Convert Three.js local coordinates (x East, -z North) back to absolute Lambert-93 (X, Y)
 * using Float64 origin + floating origin accumulators.
 */
export function localToLambert93(
  localX: number,
  localZ: number,
  globalOriginX: number,
  globalOriginZ: number,
  floatingOriginX = 0,
  floatingOriginZ = 0,
): LambertCoords {
  return {
    x: globalOriginX + floatingOriginX + localX,
    y: globalOriginZ + floatingOriginZ - localZ,
  };
}

/**
 * Convert absolute Lambert-93 (X, Y) to Three.js local coordinates (x East, -z North).
 */
export function lambert93ToLocal(
  lambertX: number,
  lambertY: number,
  globalOriginX: number,
  globalOriginZ: number,
  floatingOriginX = 0,
  floatingOriginZ = 0,
): { x: number; z: number } {
  return {
    x: lambertX - globalOriginX - floatingOriginX,
    z: -(lambertY - globalOriginZ - floatingOriginZ),
  };
}
