import * as THREE from 'three';
import { lambert93ToLocal, localToLambert93 } from '../geo/projection';
import { createBuildingsLayer } from './BuildingsLayer';
import { createTerrainMesh } from './TerrainMesh';
import type {
  BuildingFeature,
  TileData,
  TileFootprint,
  TileManifest,
  TileManifestEntry,
  TileStats,
} from '../types/tiles';

export const LOAD_RADIUS = 1;
export const UNLOAD_RADIUS = 2;
export const FLOATING_ORIGIN_THRESHOLD_M = 400;

export interface LoadedTile {
  entry: TileManifestEntry;
  data: TileData;
  group: THREE.Group;
  terrainMesh: THREE.Mesh;
  buildingsMesh: THREE.Mesh | null;
  buildings: BuildingFeature[];
}

export type TileFetcher = (file: string) => Promise<TileData>;
export type DynamicTileBuilder = (
  ix: number,
  iz: number,
  centerX: number,
  centerZ: number,
) => Promise<TileData>;

function disposeGroupResources(group: THREE.Group): void {
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      if (Array.isArray(obj.material)) {
        for (const m of obj.material) m.dispose();
      } else {
        obj.material.dispose();
      }
    }
  });
}

export class TileManager {
  readonly manifest: TileManifest;
  readonly rootGroup: THREE.Group;

  /** Accumulated floating origin shift in Lambert-93 meters (Float64). */
  floatingOriginX = 0;
  floatingOriginZ = 0;

  private readonly loaded = new Map<string, LoadedTile>();
  private readonly inFlight = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly tileByGrid = new Map<string, TileManifestEntry>();
  private readonly fetcher: TileFetcher;
  private onTilesChanged?: () => void;
  private onFloatingOriginShift?: (dx: number, dz: number) => void;
  private dynamicTileBuilder?: DynamicTileBuilder;

  constructor(
    manifest: TileManifest,
    rootGroup: THREE.Group,
    fetcher: TileFetcher = async (file) => {
      const res = await fetch(file);
      if (!res.ok) throw new Error(`Failed to fetch tile ${file}: ${res.status}`);
      return res.json();
    },
    onTilesChanged?: () => void,
    onFloatingOriginShift?: (dx: number, dz: number) => void,
    dynamicTileBuilder?: DynamicTileBuilder,
  ) {
    this.manifest = manifest;
    this.rootGroup = rootGroup;
    this.fetcher = fetcher;
    this.onTilesChanged = onTilesChanged;
    this.onFloatingOriginShift = onFloatingOriginShift;
    this.dynamicTileBuilder = dynamicTileBuilder;

    for (const entry of manifest.tiles) {
      this.tileByGrid.set(`${entry.ix}_${entry.iz}`, entry);
    }
  }

  /**
   * Re-center local Three.js coordinates when camera target drifts beyond FLOATING_ORIGIN_THRESHOLD_M
   * to prevent Float32 vertex jitter in WebGL.
   */
  recenterIfNeeded(camera: THREE.Camera, controlsTarget: THREE.Vector3): boolean {
    const dist = Math.hypot(controlsTarget.x, controlsTarget.z);
    if (dist <= FLOATING_ORIGIN_THRESHOLD_M) {
      return false;
    }

    const dx = controlsTarget.x;
    const dz = controlsTarget.z;

    this.floatingOriginX += dx;
    this.floatingOriginZ -= dz;

    camera.position.x -= dx;
    camera.position.z -= dz;
    controlsTarget.x -= dx;
    controlsTarget.z -= dz;

    for (const tile of this.loaded.values()) {
      tile.group.position.x -= dx;
      tile.group.position.z -= dz;
    }

    this.onFloatingOriginShift?.(dx, dz);
    return true;
  }

  /**
   * Update loaded/unloaded tiles around `controlsTarget` and apply Floating Origin if needed.
   */
  async update(camera: THREE.Camera, controlsTarget: THREE.Vector3): Promise<void> {
    this.recenterIfNeeded(camera, controlsTarget);

    const targetLambert = localToLambert93(
      controlsTarget.x,
      controlsTarget.z,
      this.manifest.globalOriginX,
      this.manifest.globalOriginZ,
      this.floatingOriginX,
      this.floatingOriginZ,
    );

    const centerIx = Math.round(
      (targetLambert.x - this.manifest.globalOriginX) / this.manifest.tileSize,
    );
    const centerIz = Math.round(
      (this.manifest.globalOriginZ - targetLambert.y) / this.manifest.tileSize,
    );

    let changed = false;

    // 1. Unload tiles outside UNLOAD_RADIUS
    for (const [id, loadedTile] of this.loaded.entries()) {
      const distChebyshev = Math.max(
        Math.abs(loadedTile.entry.ix - centerIx),
        Math.abs(loadedTile.entry.iz - centerIz),
      );
      if (distChebyshev > UNLOAD_RADIUS) {
        this.rootGroup.remove(loadedTile.group);
        disposeGroupResources(loadedTile.group);
        this.loaded.delete(id);
        changed = true;
      }
    }

    // 2. Load tiles inside LOAD_RADIUS in parallel (manifest or dynamic IGN 3D builder)
    const toLoad: Array<{ entry: TileManifestEntry; isDynamic: boolean }> = [];
    for (let dz = -LOAD_RADIUS; dz <= LOAD_RADIUS; dz++) {
      for (let dx = -LOAD_RADIUS; dx <= LOAD_RADIUS; dx++) {
        const ix = centerIx + dx;
        const iz = centerIz + dz;
        const gridKey = `${ix}_${iz}`;
        const existing = this.tileByGrid.get(gridKey);
        if (existing) {
          if (!this.loaded.has(existing.id) && !this.inFlight.has(existing.id)) {
            toLoad.push({ entry: existing, isDynamic: false });
          }
        } else if (this.dynamicTileBuilder) {
          const id = `tile_${ix}_${iz}`;
          if (
            !this.loaded.has(id) &&
            !this.inFlight.has(id) &&
            !this.failed.has(id)
          ) {
            const centerX = Number((this.manifest.globalOriginX + ix * this.manifest.tileSize).toFixed(2));
            const centerZ = Number((this.manifest.globalOriginZ - iz * this.manifest.tileSize).toFixed(2));
            toLoad.push({
              entry: {
                id,
                ix,
                iz,
                centerX,
                centerZ,
                file: '',
                pointCount: 1024,
                buildingCount: 0,
              },
              isDynamic: true,
            });
          }
        }
      }
    }

    if (toLoad.length > 0) {
      await Promise.allSettled(
        toLoad.map(async ({ entry, isDynamic }) => {
          this.inFlight.add(entry.id);
          try {
            const data = isDynamic
              ? await this.dynamicTileBuilder!(
                  entry.ix,
                  entry.iz,
                  entry.centerX,
                  entry.centerZ,
                )
              : await this.fetcher(entry.file);
            entry.buildingCount = data.buildings.length;
            entry.pointCount = data.elevations.length;
            // Re-check if still within UNLOAD_RADIUS after async fetch
            const tileGroup = new THREE.Group();
            tileGroup.name = entry.id;

            const localPos = lambert93ToLocal(
              data.centerX,
              data.centerZ,
              this.manifest.globalOriginX,
              this.manifest.globalOriginZ,
              this.floatingOriginX,
              this.floatingOriginZ,
            );
            tileGroup.position.set(localPos.x, 0, localPos.z);

            const terrainMesh = createTerrainMesh(data, this.manifest.globalOriginY);
            tileGroup.add(terrainMesh);

            const { mesh: buildingsMesh, buildings } = createBuildingsLayer(
              data,
              this.manifest.globalOriginY,
            );
            if (buildingsMesh) tileGroup.add(buildingsMesh);

            this.rootGroup.add(tileGroup);
            this.loaded.set(entry.id, {
              entry,
              data,
              group: tileGroup,
              terrainMesh,
              buildingsMesh,
              buildings,
            });
            changed = true;
          } catch {
            if (isDynamic) this.failed.add(entry.id);
          } finally {
            this.inFlight.delete(entry.id);
          }
        }),
      );
    }

    if (changed) {
      this.onTilesChanged?.();
    }
  }

  getLoadedTiles(): LoadedTile[] {
    return Array.from(this.loaded.values());
  }

  getActiveFootprints(): TileFootprint[] {
    return Array.from(this.loaded.values()).map(({ entry }) => ({
      id: entry.id,
      ix: entry.ix,
      iz: entry.iz,
      centerX: entry.centerX,
      centerZ: entry.centerZ,
      tileSize: this.manifest.tileSize,
    }));
  }

  getStats(): TileStats {
    let totalPoints = 0;
    let totalBuildings = 0;
    for (const t of this.loaded.values()) {
      totalPoints += t.entry.pointCount;
      totalBuildings += t.buildings.length;
    }
    const tileArea = this.manifest.tileSize * this.manifest.tileSize;
    return {
      loadedTiles: this.loaded.size,
      totalPoints,
      totalBuildings,
      coveredAreaM2: this.loaded.size * tileArea,
    };
  }

  dispose(): void {
    for (const tile of this.loaded.values()) {
      this.rootGroup.remove(tile.group);
      disposeGroupResources(tile.group);
    }
    this.loaded.clear();
    this.inFlight.clear();
  }
}
