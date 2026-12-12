import { Copc, type Getter, type Hierarchy } from 'copc';
import { createLazPerf, type LazPerf } from 'laz-perf';
import lazPerfWasmUrl from 'laz-perf/lib/web/laz-perf.wasm?url';

export interface CopcWorkerRequest {
  type: 'load';
  requestId: string;
  ix: number;
  iz: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
  referenceMinZ: number | null;
  maxPoints: number;
  urls: string[];
}

export interface CopcWorkerAbort {
  type: 'abort';
  requestId: string;
}

export interface CopcWorkerSuccess {
  type: 'result';
  requestId: string;
  ix: number;
  iz: number;
  pointCount: number;
  minZ: number;
  positions: Float32Array;
  colors: Float32Array;
}

export interface CopcWorkerError {
  type: 'error';
  requestId: string;
  message: string;
}

let lazPerfPromise: Promise<LazPerf> | null = null;
const activeControllers = new Map<string, AbortController>();
const copcHeaderCache = new Map<string, Promise<Copc>>();
const hierarchyPageCache = new Map<string, Promise<Hierarchy.Subtree>>();

const MAX_RETRIES_429 = 3;
const BASE_BACKOFF_MS = 800;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getLazPerf(): Promise<LazPerf> {
  if (!lazPerfPromise) {
    lazPerfPromise = createLazPerf({
      locateFile: () => lazPerfWasmUrl,
    });
  }
  return lazPerfPromise!;
}

function createAbortableHttpGetter(url: string, signal: AbortSignal): Getter {
  return async (begin: number, end: number): Promise<Uint8Array> => {
    let attempt = 0;
    while (true) {
      const res = await fetch(url, {
        headers: { Range: `bytes=${begin}-${end - 1}` },
        signal,
      });

      if (res.status === 429 || res.status === 503) {
        if (attempt >= MAX_RETRIES_429) {
          throw new Error(`HTTP ${res.status} rate-limited for ${url}`);
        }
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader
          ? Number(retryAfterHeader) * 1000
          : BASE_BACKOFF_MS * Math.pow(2, attempt);
        const delayMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : BASE_BACKOFF_MS * Math.pow(2, attempt);
        attempt++;
        await sleepWithAbort(delayMs, signal);
        continue;
      }

      if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP Range failed (${res.status}) for ${url}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
  };
}

function getCachedCopc(url: string, getter: Getter): Promise<Copc> {
  let cached = copcHeaderCache.get(url);
  if (!cached) {
    cached = Copc.create(getter).catch((err) => {
      copcHeaderCache.delete(url);
      throw err;
    });
    copcHeaderCache.set(url, cached);
  }
  return cached;
}

function getCachedHierarchyPage(
  url: string,
  getter: Getter,
  page: Hierarchy.Page,
): Promise<Hierarchy.Subtree> {
  const key = `${url}:${page.pageOffset}:${page.pageLength}`;
  let cached = hierarchyPageCache.get(key);
  if (!cached) {
    cached = Copc.loadHierarchyPage(getter, page).catch((err) => {
      hierarchyPageCache.delete(key);
      throw err;
    });
    hierarchyPageCache.set(key, cached);
  }
  return cached;
}

function parseNodeKey(key: string): [number, number, number, number] {
  const [d, x, y, z] = key.split('-').map(Number);
  return [d, x, y, z];
}

function nodeIntersectsBBox(
  key: string,
  cube: number[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  const [d, x, y] = parseNodeKey(key);
  const span = cube[3] - cube[0];
  const nodeSize = span / (1 << d);
  const nMinX = cube[0] + x * nodeSize;
  const nMaxX = nMinX + nodeSize;
  const nMinY = cube[1] + y * nodeSize;
  const nMaxY = nMinY + nodeSize;

  return nMaxX >= minX && nMinX <= maxX && nMaxY >= minY && nMinY <= maxY;
}

function colorForClassification(cls: number, yNorm: number): [number, number, number] {
  switch (cls) {
    case 2: // Ground
      return [0.45 + yNorm * 0.15, 0.42 + yNorm * 0.12, 0.36];
    case 3:
    case 4:
    case 5: // Vegetation
      return [0.22, 0.52 + yNorm * 0.15, 0.28];
    case 6: // Building
      return [0.85, 0.80, 0.72];
    case 9: // Water
      return [0.12, 0.45, 0.68];
    default:
      return [0.65, 0.68, 0.72];
  }
}

self.onmessage = async (event: MessageEvent<CopcWorkerRequest | CopcWorkerAbort>) => {
  const msg = event.data;
  if (msg.type === 'abort') {
    activeControllers.get(msg.requestId)?.abort();
    activeControllers.delete(msg.requestId);
    return;
  }

  const controller = new AbortController();
  activeControllers.set(msg.requestId, controller);

  try {
    const lazPerf = await getLazPerf();
    const collectedX: number[] = [];
    const collectedY: number[] = [];
    const collectedZ: number[] = [];
    const collectedCls: number[] = [];
    let tileMinZ = Infinity;

    for (const url of msg.urls) {
      if (controller.signal.aborted) break;
      const getter = createAbortableHttpGetter(url, controller.signal);
      const copc = await getCachedCopc(url, getter);
      const cube = copc.info.cube;

      const pageQueue: Hierarchy.Page[] = [copc.info.rootHierarchyPage];
      const nodesToLoad: Array<{ key: string; node: Hierarchy.Node }> = [];

      while (pageQueue.length > 0 && !controller.signal.aborted) {
        const page = pageQueue.shift()!;
        const subtree = await getCachedHierarchyPage(url, getter, page);

        for (const [key, node] of Object.entries(subtree.nodes)) {
          if (!node) continue;
          const [depth] = parseNodeKey(key);
          if (depth <= 3 && nodeIntersectsBBox(key, cube, msg.minX, msg.minY, msg.maxX, msg.maxY)) {
            nodesToLoad.push({ key, node });
          }
        }
        for (const [key, subPage] of Object.entries(subtree.pages)) {
          if (!subPage) continue;
          const [depth] = parseNodeKey(key);
          if (depth <= 3 && nodeIntersectsBBox(key, cube, msg.minX, msg.minY, msg.maxX, msg.maxY)) {
            pageQueue.push(subPage);
          }
        }
      }

      for (const { node } of nodesToLoad) {
        if (controller.signal.aborted || collectedX.length >= msg.maxPoints) break;
        const view = await Copc.loadPointDataView(getter, copc, node, {
          lazPerf,
          include: ['X', 'Y', 'Z', 'Classification'],
        });

        const getX = view.getter('X');
        const getY = view.getter('Y');
        const getZ = view.getter('Z');
        const getCls = view.getter('Classification');

        for (let i = 0; i < view.pointCount; i++) {
          if (collectedX.length >= msg.maxPoints) break;
          const lx = getX(i);
          const ly = getY(i);
          if (lx < msg.minX || lx > msg.maxX || ly < msg.minY || ly > msg.maxY) continue;

          const lz = getZ(i);
          if (lz < tileMinZ) tileMinZ = lz;

          collectedX.push(lx);
          collectedY.push(ly);
          collectedZ.push(lz);
          collectedCls.push(getCls(i));
        }
      }
    }

    if (controller.signal.aborted) return;

    const count = collectedX.length;
    const refZ = msg.referenceMinZ ?? (Number.isFinite(tileMinZ) ? tileMinZ : 0);
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);

    for (let i = 0; i < count; i++) {
      // Float64 -> Float32 recentering around tile center and common referenceMinZ
      positions[i * 3] = collectedX[i] - msg.centerX;
      positions[i * 3 + 1] = collectedZ[i] - refZ;
      positions[i * 3 + 2] = -(collectedY[i] - msg.centerY);

      const yNorm = Math.max(0, Math.min(1, (collectedZ[i] - refZ) / 30));
      const [r, g, b] = colorForClassification(collectedCls[i], yNorm);
      colors[i * 3] = r;
      colors[i * 3 + 1] = g;
      colors[i * 3 + 2] = b;
    }

    const response: CopcWorkerSuccess = {
      type: 'result',
      requestId: msg.requestId,
      ix: msg.ix,
      iz: msg.iz,
      pointCount: count,
      minZ: Number.isFinite(tileMinZ) ? tileMinZ : refZ,
      positions,
      colors,
    };

    (self as unknown as Worker).postMessage(response, [
      positions.buffer,
      colors.buffer,
    ]);
  } catch (err) {
    if (controller.signal.aborted) return;
    const errorMsg: CopcWorkerError = {
      type: 'error',
      requestId: msg.requestId,
      message: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(errorMsg);
  } finally {
    activeControllers.delete(msg.requestId);
  }
};
