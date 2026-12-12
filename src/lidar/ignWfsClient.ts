export interface LambertBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const IGN_WFS_ENDPOINT = 'https://data.geopf.fr/wfs/ows';
const IGN_LIDAR_TYPENAME = 'IGNF_LIDAR-HD_METADONNEE:metadata';

export class IgnWfsClient {
  private readonly cache = new Map<string, string[]>();
  private readonly inFlight = new Map<string, Promise<string[]>>();

  private static bboxKey(bbox: LambertBBox): string {
    return `${Math.floor(bbox.minX)},${Math.floor(bbox.minY)},${Math.ceil(bbox.maxX)},${Math.ceil(bbox.maxY)}`;
  }

  /**
   * Query IGN WFS to discover all `.copc.laz` URLs intersecting a Lambert-93 bounding box.
   * Handles border tiles intersecting 2+ IGN slabs and caches results by BBox.
   */
  async getCopcUrlsForBBox(bbox: LambertBBox, signal?: AbortSignal): Promise<string[]> {
    const key = IgnWfsClient.bboxKey(bbox);
    const cached = this.cache.get(key);
    if (cached) return cached;

    const existingPromise = this.inFlight.get(key);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      const params = new URLSearchParams({
        service: 'WFS',
        version: '2.0.0',
        request: 'GetFeature',
        typeNames: IGN_LIDAR_TYPENAME,
        outputFormat: 'application/json',
        srsName: 'EPSG:2154',
        propertyName: 'url_npl',
        count: '4',
        bbox: `${bbox.minX},${bbox.minY},${bbox.maxX},${bbox.maxY},EPSG:2154`,
      });

      const res = await fetch(`${IGN_WFS_ENDPOINT}?${params.toString()}`, { signal });
      if (!res.ok) {
        throw new Error(`IGN WFS error ${res.status}`);
      }

      const geojson = (await res.json()) as {
        features?: Array<{ properties?: Record<string, unknown> }>;
      };

      const urls = new Set<string>();
      for (const feature of geojson.features ?? []) {
        const props = feature.properties ?? {};
        const rawUrl =
          props.url_npl ??
          props.url ??
          props.url_telech ??
          props.lien_telechargement ??
          props.copc_url;
        if (typeof rawUrl === 'string' && rawUrl.length > 0) {
          urls.add(rawUrl);
        }
      }

      const list = Array.from(urls);
      this.cache.set(key, list);
      return list;
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  clearCache(): void {
    this.cache.clear();
    this.inFlight.clear();
  }
}
