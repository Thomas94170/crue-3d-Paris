import * as THREE from 'three';
import { lambert93ToLocal, localToLambert93 } from '../geo/projection';
import type { TileFootprint } from '../types/tiles';
import type {
  CopcWorkerError,
  CopcWorkerRequest,
  CopcWorkerSuccess,
} from './copcTile.worker';
import { IgnWfsClient, type LambertBBox } from './ignWfsClient';

export const COPC_TILE_SIZE_M = 200;
export const COPC_LOAD_RADIUS = 1; // 3x3 = 600m x 600m
export const COPC_UNLOAD_RADIUS = 3;
export const COPC_FLOATING_ORIGIN_THRESHOLD_M = 400;
const MAX_POINTS_PER_TILE = 60000;
const MAX_CONCURRENT_JOBS = 1;

export interface LoadedCopcTile {
  key: string;
  ix: number;
  iz: number;
  centerX: number;
  centerY: number;
  pointCount: number;
  points: THREE.Points;
}

export interface CopcTilePayload {
  pointCount: number;
  minZ: number;
  positions: Float32Array;
  colors: Float32Array;
}

export type CopcTileLoader = (
  params: {
    ix: number;
    iz: number;
    bbox: LambertBBox;
    centerX: number;
    centerY: number;
    referenceMinZ: number | null;
    urls: string[];
  },
  signal: AbortSignal,
) => Promise<CopcTilePayload>;

export interface CopcTileManagerOptions {
  originLambertX: number;
  originLambertY: number;
  rootGroup: THREE.Group;
  wfsClient?: IgnWfsClient;
  tileLoader?: CopcTileLoader;
  onTilesChanged?: () => void;
  onFloatingOriginShift?: (dx: number, dz: number) => void;
}

interface QueuedJob {
  key: string;
  ix: number;
  iz: number;
}

export class CopcTileManager {
  originLambertX: number;
  originLambertY: number;
  readonly rootGroup: THREE.Group;

  /** Accumulated floating origin offset in Lambert-93 meters (Float64). */
  floatingOffset = { x: 0, z: 0 };

  /** Common reference altitude fixed on the first loaded tile. */
  referenceMinZ: number | null = null;

  private readonly wfsClient: IgnWfsClient;
  private readonly customLoader?: CopcTileLoader;
  private readonly onTilesChanged?: () => void;
  private readonly onFloatingOriginShift?: (dx: number, dz: number) => void;

  private readonly loadedTiles = new Map<string, LoadedCopcTile>();
  private readonly pendingKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly queue: QueuedJob[] = [];
  private readonly inFlightControllers = new Map<string, AbortController>();

  private activeJobs = 0;
  private worker: Worker | null = null;
  private workerPending = new Map<
    string,
    { resolve: (res: CopcTilePayload) => void; reject: (err: Error) => void }
  >();
  private disposed = false;

  constructor(options: CopcTileManagerOptions) {
    this.originLambertX = options.originLambertX;
    this.originLambertY = options.originLambertY;
    this.rootGroup = options.rootGroup;
    this.wfsClient = options.wfsClient ?? new IgnWfsClient();
    this.customLoader = options.tileLoader;
    this.onTilesChanged = options.onTilesChanged;
    this.onFloatingOriginShift = options.onFloatingOriginShift;
  }

  private static tileKey(ix: number, iz: number): string {
    return `${ix}_${iz}`;
  }

  private getOrCreateWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./copcTile.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (
        event: MessageEvent<CopcWorkerSuccess | CopcWorkerError>,
      ) => {
        const msg = event.data;
        const pending = this.workerPending.get(msg.requestId);
        if (!pending) return;
        this.workerPending.delete(msg.requestId);

        if (msg.type === 'result') {
          pending.resolve({
            pointCount: msg.pointCount,
            minZ: msg.minZ,
            positions: msg.positions,
            colors: msg.colors,
          });
        } else {
          pending.reject(new Error(msg.message));
        }
      };
    }
    return this.worker;
  }

  private loadViaWorker(
    params: Parameters<CopcTileLoader>[0],
    signal: AbortSignal,
  ): Promise<CopcTilePayload> {
    if (this.customLoader) {
      return this.customLoader(params, signal);
    }

    const worker = this.getOrCreateWorker();
    const requestId = `${params.ix}_${params.iz}_${Date.now()}_${Math.random()}`;

    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        this.workerPending.delete(requestId);
        worker.postMessage({ type: 'abort', requestId });
        reject(new DOMException('Aborted', 'AbortError'));
      };

      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });
      this.workerPending.set(requestId, {
        resolve: (res) => {
          signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      const req: CopcWorkerRequest = {
        type: 'load',
        requestId,
        ix: params.ix,
        iz: params.iz,
        minX: params.bbox.minX,
        minY: params.bbox.minY,
        maxX: params.bbox.maxX,
        maxY: params.bbox.maxY,
        centerX: params.centerX,
        centerY: params.centerY,
        referenceMinZ: params.referenceMinZ,
        maxPoints: MAX_POINTS_PER_TILE,
        urls: params.urls,
      };
      worker.postMessage(req);
    });
  }

  /**
   * Re-center local Three.js coordinates when controls.target drifts > 400 m.
   */
  recenterIfNeeded(camera: THREE.Camera, controlsTarget: THREE.Vector3): boolean {
    const dist = Math.hypot(controlsTarget.x, controlsTarget.z);
    if (dist <= COPC_FLOATING_ORIGIN_THRESHOLD_M) return false;

    const dx = controlsTarget.x;
    const dz = controlsTarget.z;

    this.floatingOffset.x += dx;
    this.floatingOffset.z -= dz;

    camera.position.x -= dx;
    camera.position.z -= dz;
    controlsTarget.x -= dx;
    controlsTarget.z -= dz;

    for (const tile of this.loadedTiles.values()) {
      tile.points.position.x -= dx;
      tile.points.position.z -= dz;
    }

    this.onFloatingOriginShift?.(dx, dz);
    return true;
  }

  /**
   * Update virtual 200m grid around controls.target:
   * - Unload tiles beyond UNLOAD_RADIUS = 3
   * - Queue missing tiles within LOAD_RADIUS = 1 (3x3 = 600m x 600m)
   */
  update(camera: THREE.Camera, controlsTarget: THREE.Vector3): void {
    if (this.disposed) return;

    this.recenterIfNeeded(camera, controlsTarget);

    const targetLambert = localToLambert93(
      controlsTarget.x,
      controlsTarget.z,
      this.originLambertX,
      this.originLambertY,
      this.floatingOffset.x,
      this.floatingOffset.z,
    );

    const centerIx = Math.round(
      (targetLambert.x - this.originLambertX) / COPC_TILE_SIZE_M,
    );
    const centerIz = Math.round(
      (this.originLambertY - targetLambert.y) / COPC_TILE_SIZE_M,
    );

    let changed = false;

    // 1. Unload tiles beyond UNLOAD_RADIUS = 3
    for (const [key, tile] of this.loadedTiles.entries()) {
      const dist = Math.max(Math.abs(tile.ix - centerIx), Math.abs(tile.iz - centerIz));
      if (dist > COPC_UNLOAD_RADIUS) {
        this.rootGroup.remove(tile.points);
        tile.points.geometry.dispose();
        if (Array.isArray(tile.points.material)) {
          for (const m of tile.points.material) m.dispose();
        } else {
          tile.points.material.dispose();
        }
        this.loadedTiles.delete(key);
        changed = true;
      }
    }

    // 2. Queue missing tiles in LOAD_RADIUS = 1 (3x3)
    for (let dz = -COPC_LOAD_RADIUS; dz <= COPC_LOAD_RADIUS; dz++) {
      for (let dx = -COPC_LOAD_RADIUS; dx <= COPC_LOAD_RADIUS; dx++) {
        const ix = centerIx + dx;
        const iz = centerIz + dz;
        const key = CopcTileManager.tileKey(ix, iz);

        if (
          this.loadedTiles.has(key) ||
          this.pendingKeys.has(key) ||
          this.failedKeys.has(key)
        ) {
          continue;
        }

        this.pendingKeys.add(key);
        this.queue.push({ key, ix, iz });
      }
    }

    if (changed) {
      this.onTilesChanged?.();
    }

    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.activeJobs < MAX_CONCURRENT_JOBS && this.queue.length > 0 && !this.disposed) {
      const job = this.queue.shift()!;
      this.activeJobs++;
      void this.processJob(job).finally(() => {
        this.activeJobs--;
        this.pumpQueue();
      });
    }
  }

  private async processJob(job: QueuedJob): Promise<void> {
    const controller = new AbortController();
    this.inFlightControllers.set(job.key, controller);

    const centerX = this.originLambertX + job.ix * COPC_TILE_SIZE_M;
    const centerY = this.originLambertY - job.iz * COPC_TILE_SIZE_M;
    const half = COPC_TILE_SIZE_M / 2;
    const bbox: LambertBBox = {
      minX: centerX - half,
      minY: centerY - half,
      maxX: centerX + half,
      maxY: centerY + half,
    };

    try {
      const urls = await this.wfsClient.getCopcUrlsForBBox(bbox, controller.signal);
      if (controller.signal.aborted || this.disposed) return;

      if (urls.length === 0) {
        this.failedKeys.add(job.key);
        return;
      }

      const payload = await this.loadViaWorker(
        {
          ix: job.ix,
          iz: job.iz,
          bbox,
          centerX,
          centerY,
          referenceMinZ: this.referenceMinZ,
          urls,
        },
        controller.signal,
      );

      if (controller.signal.aborted || this.disposed) return;

      if (this.referenceMinZ === null && Number.isFinite(payload.minZ)) {
        this.referenceMinZ = payload.minZ;
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(payload.positions, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(payload.colors, 3));

      const mat = new THREE.PointsMaterial({
        size: 1.4,
        vertexColors: true,
        sizeAttenuation: true,
      });

      const points = new THREE.Points(geo, mat);
      points.name = `copc_${job.key}`;

      const localPos = lambert93ToLocal(
        centerX,
        centerY,
        this.originLambertX,
        this.originLambertY,
        this.floatingOffset.x,
        this.floatingOffset.z,
      );
      points.position.set(localPos.x, 0, localPos.z);

      this.rootGroup.add(points);
      this.loadedTiles.set(job.key, {
        key: job.key,
        ix: job.ix,
        iz: job.iz,
        centerX,
        centerY,
        pointCount: payload.pointCount,
        points,
      });

      this.onTilesChanged?.();
    } catch (err) {
      const msg = (err as Error)?.message ?? '';
      // Don't permanently blacklist tiles on transient 429/503 rate limits
      if ((err as Error)?.name !== 'AbortError' && !msg.includes('429') && !msg.includes('503')) {
        this.failedKeys.add(job.key);
      }
    } finally {
      this.inFlightControllers.delete(job.key);
      this.pendingKeys.delete(job.key);
    }
  }

  /**
   * Cancel all in-flight requests and jump to a new city/origin anywhere in France.
   */
  jumpToCity(newOriginLambertX: number, newOriginLambertY: number): void {
    this.cancelInFlight();
    this.clearLoadedTiles();
    this.originLambertX = newOriginLambertX;
    this.originLambertY = newOriginLambertY;
    this.floatingOffset = { x: 0, z: 0 };
    this.referenceMinZ = null;
    this.failedKeys.clear();
  }

  getActiveFootprints(): TileFootprint[] {
    return Array.from(this.loadedTiles.values()).map((t) => ({
      id: t.key,
      ix: t.ix,
      iz: t.iz,
      centerX: t.centerX,
      centerZ: t.centerY,
      tileSize: COPC_TILE_SIZE_M,
    }));
  }

  getLoadedTiles(): LoadedCopcTile[] {
    return Array.from(this.loadedTiles.values());
  }

  private cancelInFlight(): void {
    this.queue.length = 0;
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    this.inFlightControllers.clear();
    this.pendingKeys.clear();
  }

  private clearLoadedTiles(): void {
    for (const tile of this.loadedTiles.values()) {
      this.rootGroup.remove(tile.points);
      tile.points.geometry.dispose();
      if (Array.isArray(tile.points.material)) {
        for (const m of tile.points.material) m.dispose();
      } else {
        tile.points.material.dispose();
      }
    }
    this.loadedTiles.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelInFlight();
    this.clearLoadedTiles();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.workerPending.clear();
  }
}
