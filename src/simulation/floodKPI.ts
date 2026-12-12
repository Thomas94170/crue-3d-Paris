import type { BuildingFeature } from '../types/tiles';

export interface FloodKPI {
  affectedBuildings: number;
  floodedGroundAreaM2: number;
  estimatedDwellings: number;
  affectedErp: number;
  maxWaterDepthM: number;
}

/**
 * Compute real-time flood impact KPIs for a set of buildings and their flooded flags.
 */
export function computeFloodKPI(
  buildings: BuildingFeature[],
  floodedFlags: boolean[],
  waterLevelNgf: number,
): FloodKPI {
  let affectedBuildings = 0;
  let floodedGroundAreaM2 = 0;
  let estimatedDwellings = 0;
  let affectedErp = 0;
  let maxWaterDepthM = 0;

  for (let i = 0; i < buildings.length; i++) {
    if (!floodedFlags[i]) continue;
    const b = buildings[i];
    affectedBuildings++;
    floodedGroundAreaM2 += b.areaM2;

    if (b.category === 'erp') {
      affectedErp++;
    } else if (b.category === 'residential') {
      estimatedDwellings +=
        typeof b.dwellingsCount === 'number' && b.dwellingsCount > 0
          ? b.dwellingsCount
          : Math.max(1, Math.round((b.areaM2 * b.levels * 0.75) / 55));
    }

    const depth = Math.max(0, waterLevelNgf - b.baseElevation);
    if (depth > maxWaterDepthM) {
      maxWaterDepthM = depth;
    }
  }

  return {
    affectedBuildings,
    floodedGroundAreaM2: Math.round(floodedGroundAreaM2),
    estimatedDwellings,
    affectedErp,
    maxWaterDepthM: Number(maxWaterDepthM.toFixed(2)),
  };
}
