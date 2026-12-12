import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  FLOATING_ORIGIN_THRESHOLD_M,
  TileManager,
} from '../src/scene/TileManager';
import { localToLambert93 } from '../src/geo/projection';
import type { TileData, TileManifest } from '../src/types/tiles';

function makeManifest(): TileManifest {
  const tiles = [];
  for (let iz = -2; iz <= 2; iz++) {
    for (let ix = -2; ix <= 2; ix++) {
      tiles.push({
        id: `tile_${ix}_${iz}`,
        ix,
        iz,
        centerX: 652000 + ix * 250,
        centerZ: 6861000 - iz * 250,
        file: `/tiles/tile_${ix}_${iz}.json`,
        pointCount: 4,
        buildingCount: 0,
      });
    }
  }
  return {
    globalOriginX: 652000,
    globalOriginY: 26.5,
    globalOriginZ: 6861000,
    tileSize: 250,
    gridCols: 5,
    gridRows: 5,
    riverBaseElevation: 26.5,
    tiles,
  };
}

function makeTileData(ix: number, iz: number): TileData {
  return {
    id: `tile_${ix}_${iz}`,
    ix,
    iz,
    centerX: 652000 + ix * 250,
    centerZ: 6861000 - iz * 250,
    tileSize: 250,
    cols: 2,
    rows: 2,
    elevations: [27, 27, 27, 27],
    riverMask: [0, 0, 0, 0],
    buildings: [],
  };
}

describe('TileManager', () => {
  it('loads a 3x3 grid around controls.target and deduplicates in-flight fetches', async () => {
    const manifest = makeManifest();
    const root = new THREE.Group();
    const fetcher = vi.fn(async (file: string) => {
      const match = file.match(/tile_(-?\d+)_(-?\d+)\.json/)!;
      return makeTileData(Number(match[1]), Number(match[2]));
    });

    const manager = new TileManager(manifest, root, fetcher);
    const camera = new THREE.PerspectiveCamera();
    const target = new THREE.Vector3(0, 0, 0);

    // Concurrent updates should not double-fetch the same tiles
    await Promise.all([manager.update(camera, target), manager.update(camera, target)]);

    expect(manager.getStats().loadedTiles).toBe(9);
    expect(fetcher).toHaveBeenCalledTimes(9);
  });

  it('unloads tiles beyond UNLOAD_RADIUS=2 and disposes GPU geometries', async () => {
    const manifest = makeManifest();
    const root = new THREE.Group();
    const manager = new TileManager(manifest, root, async (file) => {
      const match = file.match(/tile_(-?\d+)_(-?\d+)\.json/)!;
      return makeTileData(Number(match[1]), Number(match[2]));
    });

    const camera = new THREE.PerspectiveCamera();
    const target = new THREE.Vector3(0, 0, 0);
    await manager.update(camera, target);

    const tileMinus1Minus1 = manager
      .getLoadedTiles()
      .find((t) => t.entry.id === 'tile_-1_-1')!;
    const disposeSpy = vi.spyOn(tileMinus1Minus1.terrainMesh.geometry, 'dispose');

    // Move target to tile (2, 2) => distance to (-1, -1) is 3 > UNLOAD_RADIUS (2)
    target.set(500, 0, 500);
    await manager.update(camera, target);

    expect(disposeSpy).toHaveBeenCalled();
    expect(manager.getLoadedTiles().some((t) => t.entry.id === 'tile_-1_-1')).toBe(false);
  });

  it('triggers Floating Origin above 400 m while preserving exact Float64 Lambert-93 target', async () => {
    const manifest = makeManifest();
    const root = new THREE.Group();
    const manager = new TileManager(manifest, root, async (file) => {
      const match = file.match(/tile_(-?\d+)_(-?\d+)\.json/)!;
      return makeTileData(Number(match[1]), Number(match[2]));
    });

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(450, 200, 300);
    const target = new THREE.Vector3(450, 0, 200);

    const expectedBefore = localToLambert93(
      target.x,
      target.z,
      manifest.globalOriginX,
      manifest.globalOriginZ,
      manager.floatingOriginX,
      manager.floatingOriginZ,
    );

    expect(Math.hypot(target.x, target.z)).toBeGreaterThan(FLOATING_ORIGIN_THRESHOLD_M);
    await manager.update(camera, target);

    expect(target.x).toBeCloseTo(0, 6);
    expect(target.z).toBeCloseTo(0, 6);

    const after = localToLambert93(
      target.x,
      target.z,
      manifest.globalOriginX,
      manifest.globalOriginZ,
      manager.floatingOriginX,
      manager.floatingOriginZ,
    );

    expect(after.x).toBeCloseTo(expectedBefore.x, 6);
    expect(after.y).toBeCloseTo(expectedBefore.y, 6);
  });

  it('recovers exact Lambert-93 coordinates when raycasting a terrain mesh after Floating Origin shift', async () => {
    const manifest = makeManifest();
    const root = new THREE.Group();
    const manager = new TileManager(manifest, root, async (file) => {
      const match = file.match(/tile_(-?\d+)_(-?\d+)\.json/)!;
      return makeTileData(Number(match[1]), Number(match[2]));
    });

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(500, 200, 250);
    const target = new THREE.Vector3(500, 0, 0);
    await manager.update(camera, target);

    // Tile (2, 0) is centered at Lambert-93 (652500, 6861000)
    const tile20 = manager.getLoadedTiles().find((t) => t.entry.id === 'tile_2_0')!;
    root.updateMatrixWorld(true);

    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0, 50, 0),
      new THREE.Vector3(0, -1, 0),
    );
    const hits = raycaster.intersectObject(tile20.terrainMesh, false);
    expect(hits.length).toBeGreaterThan(0);

    const hitLambert = localToLambert93(
      hits[0].point.x,
      hits[0].point.z,
      manifest.globalOriginX,
      manifest.globalOriginZ,
      manager.floatingOriginX,
      manager.floatingOriginZ,
    );
    expect(hitLambert.x).toBeCloseTo(652500, 3);
    expect(hitLambert.y).toBeCloseTo(6861000, 3);
  });
});
