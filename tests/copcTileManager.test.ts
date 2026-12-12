import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  COPC_FLOATING_ORIGIN_THRESHOLD_M,
  COPC_TILE_SIZE_M,
  CopcTileManager,
} from '../src/lidar/CopcTileManager';
import { localToLambert93 } from '../src/geo/projection';
import { IgnWfsClient, type LambertBBox } from '../src/lidar/ignWfsClient';

function flushAsync(): Promise<void> {
  return new Promise((r) => setTimeout(r, 20));
}

describe('CopcTileManager (infinite 200m grid + WFS + Floating Origin)', () => {
  it('queues 3x3 tiles around target, avoids duplicates, and handles border tiles with 2 URLs', async () => {
    const root = new THREE.Group();
    const wfsMock = {
      getCopcUrlsForBBox: vi.fn(async (bbox: LambertBBox) => {
        // Simulate border tile overlapping 2 IGN slabs when x > 652050
        return bbox.maxX > 652050
          ? ['https://ign/dalle1.copc.laz', 'https://ign/dalle2.copc.laz']
          : ['https://ign/dalle1.copc.laz'];
      }),
    } as unknown as IgnWfsClient;

    const loaderMock = vi.fn(async () => ({
      pointCount: 2,
      minZ: 28.5,
      positions: new Float32Array([0, 0, 0, 1, 2, 1]),
      colors: new Float32Array([1, 1, 1, 0.5, 0.5, 0.5]),
    }));

    const manager = new CopcTileManager({
      originLambertX: 652000,
      originLambertY: 6861000,
      rootGroup: root,
      wfsClient: wfsMock,
      tileLoader: loaderMock,
    });

    const camera = new THREE.PerspectiveCamera();
    const target = new THREE.Vector3(0, 0, 0);

    manager.update(camera, target);
    manager.update(camera, target); // Repeated call must not duplicate
    await flushAsync();
    await flushAsync();

    expect(manager.getLoadedTiles().length).toBe(9);
    expect(manager.referenceMinZ).toBe(28.5);
    expect(loaderMock).toHaveBeenCalledTimes(9);
    expect(manager.getActiveFootprints()[0].tileSize).toBe(COPC_TILE_SIZE_M);

    manager.dispose();
  });

  it('unloads tiles beyond UNLOAD_RADIUS = 3 and disposes BufferGeometry', async () => {
    const root = new THREE.Group();
    const wfsMock = {
      getCopcUrlsForBBox: vi.fn(async () => ['https://ign/dalle.copc.laz']),
    } as unknown as IgnWfsClient;

    const manager = new CopcTileManager({
      originLambertX: 652000,
      originLambertY: 6861000,
      rootGroup: root,
      wfsClient: wfsMock,
      tileLoader: async () => ({
        pointCount: 1,
        minZ: 27,
        positions: new Float32Array([0, 0, 0]),
        colors: new Float32Array([1, 1, 1]),
      }),
    });

    const camera = new THREE.PerspectiveCamera();
    const target = new THREE.Vector3(0, 0, 0);
    manager.update(camera, target);
    await flushAsync();
    await flushAsync();

    const tileMinus1 = manager.getLoadedTiles().find((t) => t.key === '-1_-1')!;
    const disposeSpy = vi.spyOn(tileMinus1.points.geometry, 'dispose');

    // Move 800m East & South => centerIx=4, centerIz=4 => distance to (-1,-1) is 5 > 3
    target.set(800, 0, 800);
    manager.update(camera, target);

    expect(disposeSpy).toHaveBeenCalled();
    expect(manager.getLoadedTiles().some((t) => t.key === '-1_-1')).toBe(false);

    manager.dispose();
  });

  it('applies Floating Origin beyond 400m while preserving Float64 Lambert-93 coordinates', () => {
    const root = new THREE.Group();
    const manager = new CopcTileManager({
      originLambertX: 652000,
      originLambertY: 6861000,
      rootGroup: root,
      wfsClient: { getCopcUrlsForBBox: vi.fn(async () => []) } as unknown as IgnWfsClient,
    });

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(450, 200, 300);
    const target = new THREE.Vector3(450, 0, 200);

    const before = localToLambert93(
      target.x,
      target.z,
      manager.originLambertX,
      manager.originLambertY,
      manager.floatingOffset.x,
      manager.floatingOffset.z,
    );

    expect(Math.hypot(target.x, target.z)).toBeGreaterThan(COPC_FLOATING_ORIGIN_THRESHOLD_M);
    manager.recenterIfNeeded(camera, target);

    expect(target.x).toBeCloseTo(0, 6);
    expect(target.z).toBeCloseTo(0, 6);

    const after = localToLambert93(
      target.x,
      target.z,
      manager.originLambertX,
      manager.originLambertY,
      manager.floatingOffset.x,
      manager.floatingOffset.z,
    );
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);

    manager.dispose();
  });

  it('aborts in-flight requests and resets state when jumping to another city', async () => {
    const root = new THREE.Group();
    let aborted = false;

    const wfsMock = {
      getCopcUrlsForBBox: vi.fn(
        async (_bbox: LambertBBox, signal?: AbortSignal) =>
          new Promise<string[]>((resolve, reject) => {
            signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
            setTimeout(() => resolve(['https://ign/dalle.copc.laz']), 100);
          }),
      ),
    } as unknown as IgnWfsClient;

    const manager = new CopcTileManager({
      originLambertX: 652000,
      originLambertY: 6861000,
      rootGroup: root,
      wfsClient: wfsMock,
    });

    const camera = new THREE.PerspectiveCamera();
    manager.update(camera, new THREE.Vector3(0, 0, 0));
    await flushAsync();

    manager.jumpToCity(842000, 6518000); // Lyon Lambert-93
    expect(aborted).toBe(true);
    expect(manager.originLambertX).toBe(842000);
    expect(manager.getLoadedTiles().length).toBe(0);

    manager.dispose();
  });

  it('extracts url_npl from IGN WFS IGNF_LIDAR-HD_METADONNEE:metadata response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              properties: {
                url_npl:
                  'https://data.geopf.fr/telechargement/download/LiDARHD-NUALID/dalle_A.copc.laz',
              },
            },
            {
              properties: {
                url_npl:
                  'https://data.geopf.fr/telechargement/download/LiDARHD-NUALID/dalle_B.copc.laz',
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const client = new IgnWfsClient();
    const urls = await client.getCopcUrlsForBBox({
      minX: 652900,
      minY: 6861500,
      maxX: 653100,
      maxY: 6861700,
    });

    expect(urls).toEqual([
      'https://data.geopf.fr/telechargement/download/LiDARHD-NUALID/dalle_A.copc.laz',
      'https://data.geopf.fr/telechargement/download/LiDARHD-NUALID/dalle_B.copc.laz',
    ]);
    fetchSpy.mockRestore();
  });
});
