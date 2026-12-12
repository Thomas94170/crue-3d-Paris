import {
  lambert93ToWgs84,
  webMercatorMetersPerPixel,
  wgs84ToSlippyTile,
} from '../geo/projection';
import type { TileFootprint } from '../types/tiles';

const MINIMAP_SIZE_PX = 188;
const OSM_ZOOM = 15;
const OSM_TILE_PX = 256;

type CachedTile =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; img: HTMLImageElement };

export interface MiniMapOptions {
  container: HTMLElement;
  onClick: (lambertX: number, lambertY: number) => void;
}

/**
 * Pure helper: compute clicked Lambert-93 coordinates from a pixel offset relative to
 * the MiniMap2D center using Web Mercator meters/pixel scale at zoom 15.
 */
export function computeClickedLambertFromOffset(
  centerLambertX: number,
  centerLambertY: number,
  offsetXpx: number,
  offsetYpx: number,
  zoom = OSM_ZOOM,
): { x: number; y: number } {
  const { lat } = lambert93ToWgs84(centerLambertX, centerLambertY);
  const mpp = webMercatorMetersPerPixel(lat, zoom);
  return {
    x: centerLambertX + offsetXpx * mpp,
    // Canvas +Y goes South, Lambert-93 +Y goes North
    y: centerLambertY - offsetYpx * mpp,
  };
}

export class MiniMap2D {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly onClickCallback: (lambertX: number, lambertY: number) => void;
  private readonly tileCache = new Map<string, CachedTile>();

  private targetLambertX = 0;
  private targetLambertY = 0;
  private footprints: TileFootprint[] = [];
  private footprintsKey = '';
  private dirty = true;
  private disposed = false;

  private readonly handleClickBound: (e: MouseEvent) => void;

  constructor(options: MiniMapOptions) {
    this.onClickCallback = options.onClick;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'minimap-canvas';
    this.canvas.width = MINIMAP_SIZE_PX;
    this.canvas.height = MINIMAP_SIZE_PX;
    this.canvas.title = 'Cliquer pour déplacer la caméra';

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = MINIMAP_SIZE_PX * dpr;
    this.canvas.height = MINIMAP_SIZE_PX * dpr;
    this.canvas.style.width = `${MINIMAP_SIZE_PX}px`;
    this.canvas.style.height = `${MINIMAP_SIZE_PX}px`;

    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable for MiniMap2D');
    this.ctx = ctx;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.handleClickBound = (e: MouseEvent) => this.handleClick(e);
    this.canvas.addEventListener('click', this.handleClickBound);

    options.container.appendChild(this.canvas);
  }

  setState(
    targetLambertX: number,
    targetLambertY: number,
    footprints: TileFootprint[],
  ): void {
    const fpKey = footprints
      .map((f) => f.id)
      .sort()
      .join(',');

    if (
      Math.abs(targetLambertX - this.targetLambertX) < 0.25 &&
      Math.abs(targetLambertY - this.targetLambertY) < 0.25 &&
      fpKey === this.footprintsKey
    ) {
      return;
    }

    this.targetLambertX = targetLambertX;
    this.targetLambertY = targetLambertY;
    this.footprints = footprints;
    this.footprintsKey = fpKey;
    this.dirty = true;
  }

  renderIfDirty(): void {
    if (!this.dirty || this.disposed) return;
    this.dirty = false;
    this.draw();
  }

  private handleClick(e: MouseEvent): void {
    if (!Number.isFinite(this.targetLambertX) || !Number.isFinite(this.targetLambertY)) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const offsetX = e.clientX - rect.left - rect.width / 2;
    const offsetY = e.clientY - rect.top - rect.height / 2;
    const clicked = computeClickedLambertFromOffset(
      this.targetLambertX,
      this.targetLambertY,
      offsetX,
      offsetY,
      OSM_ZOOM,
    );
    if (Number.isFinite(clicked.x) && Number.isFinite(clicked.y)) {
      this.onClickCallback(clicked.x, clicked.y);
    }
  }

  private getOrLoadOsmTile(tx: number, ty: number): CachedTile {
    const key = `${OSM_ZOOM}/${tx}/${ty}`;
    const existing = this.tileCache.get(key);
    if (existing) return existing;

    const entry: CachedTile = { status: 'loading' };
    this.tileCache.set(key, entry);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (this.disposed) return;
      this.tileCache.set(key, { status: 'ready', img });
      this.dirty = true;
      this.renderIfDirty();
    };
    img.onerror = () => {
      if (this.disposed) return;
      this.tileCache.set(key, { status: 'error' });
    };
    img.src = `https://tile.openstreetmap.org/${OSM_ZOOM}/${tx}/${ty}.png`;
    return entry;
  }

  private draw(): void {
    const ctx = this.ctx;
    const size = MINIMAP_SIZE_PX;
    const half = size / 2;

    // 1. Dark fallback background
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, size, size);

    const { lon, lat } = lambert93ToWgs84(this.targetLambertX, this.targetLambertY);
    const slippy = wgs84ToSlippyTile(lon, lat, OSM_ZOOM);
    const centerPxX = slippy.exactX * OSM_TILE_PX;
    const centerPxY = slippy.exactY * OSM_TILE_PX;

    // 2. Draw surrounding OSM tiles
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = slippy.tileX + dx;
        const ty = slippy.tileY + dy;
        const cached = this.getOrLoadOsmTile(tx, ty);
        if (cached.status === 'ready') {
          const drawX = half + tx * OSM_TILE_PX - centerPxX;
          const drawY = half + ty * OSM_TILE_PX - centerPxY;
          ctx.drawImage(cached.img, drawX, drawY, OSM_TILE_PX, OSM_TILE_PX);
        }
      }
    }

    // 3. Light dark veil for contrast
    ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
    ctx.fillRect(0, 0, size, size);

    // 4. Active 3D tile footprints
    const mpp = webMercatorMetersPerPixel(lat, OSM_ZOOM);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
    ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
    ctx.lineWidth = 1;

    for (const fp of this.footprints) {
      const dxMeters = fp.centerX - this.targetLambertX;
      const dyMeters = fp.centerZ - this.targetLambertY;
      const tilePx = fp.tileSize / mpp;
      const rectX = half + dxMeters / mpp - tilePx / 2;
      const rectY = half - dyMeters / mpp - tilePx / 2;
      ctx.fillRect(rectX, rectY, tilePx, tilePx);
      ctx.strokeRect(rectX, rectY, tilePx, tilePx);
    }

    // 5. Center reticle (current camera target)
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(half - 8, half);
    ctx.lineTo(half + 8, half);
    ctx.moveTo(half, half - 8);
    ctx.lineTo(half, half + 8);
    ctx.stroke();

    ctx.fillStyle = '#f43f5e';
    ctx.beginPath();
    ctx.arc(half, half, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  dispose(): void {
    this.disposed = true;
    this.canvas.removeEventListener('click', this.handleClickBound);
    this.canvas.remove();
    this.tileCache.clear();
  }
}
