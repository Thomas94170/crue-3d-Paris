import { describe, expect, it } from 'vitest';
import { computeFloodKPI } from '../src/simulation/floodKPI';
import type { BuildingFeature } from '../src/types/tiles';

describe('computeFloodKPI', () => {
  it('computes affected buildings, ground area, dwellings/ERP and max water depth', () => {
    const buildings: BuildingFeature[] = [
      {
        id: 'b1',
        footprint: [],
        baseElevation: 27.5,
        height: 15,
        levels: 5,
        areaM2: 200,
        category: 'residential',
      },
      {
        id: 'b2',
        footprint: [],
        baseElevation: 28.0,
        height: 12,
        levels: 3,
        areaM2: 450,
        category: 'erp',
        name: 'École',
      },
      {
        id: 'b3',
        footprint: [],
        baseElevation: 33.0,
        height: 18,
        levels: 6,
        areaM2: 300,
        category: 'residential',
      },
    ];

    const kpi = computeFloodKPI(buildings, [true, true, false], 29.5);
    expect(kpi.affectedBuildings).toBe(2);
    expect(kpi.floodedGroundAreaM2).toBe(650);
    // b1: round((200 * 5 * 0.75) / 55) = round(13.63) = 14
    expect(kpi.estimatedDwellings).toBe(14);
    expect(kpi.affectedErp).toBe(1);
    expect(kpi.maxWaterDepthM).toBeCloseTo(2.0, 2);
  });

  it('prefers real BD TOPO dwellingsCount when provided', () => {
    const buildings: BuildingFeature[] = [
      {
        id: 'b_bdt',
        footprint: [],
        baseElevation: 27.0,
        height: 18,
        levels: 6,
        areaM2: 400,
        category: 'residential',
        dwellingsCount: 22,
      },
    ];
    const kpi = computeFloodKPI(buildings, [true], 28.0);
    expect(kpi.estimatedDwellings).toBe(22);
  });
});
