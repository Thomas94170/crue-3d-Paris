import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BuildingFeature, TileData } from '../types/tiles';

export interface BuildingsLayerResult {
  mesh: THREE.Mesh | null;
  buildings: BuildingFeature[];
}

/**
 * Extrude all buildings in a tile and merge them into a single BufferGeometry
 * with custom vertex attributes `aBaseElevation` and `aBuildingIndex`.
 */
export function createBuildingsLayer(
  tile: TileData,
  globalOriginY: number,
): BuildingsLayerResult {
  if (tile.buildings.length === 0) {
    return { mesh: null, buildings: [] };
  }

  const geometries: THREE.BufferGeometry[] = [];
  const validBuildings: BuildingFeature[] = [];

  for (let bIdx = 0; bIdx < tile.buildings.length; bIdx++) {
    const b = tile.buildings[bIdx];
    if (b.footprint.length < 3) continue;

    // Shape in tile-local X (East) and Y (Lambert North -> will rotate -PI/2 around X to -Z)
    const shape = new THREE.Shape();
    for (let i = 0; i < b.footprint.length; i++) {
      const lx = b.footprint[i][0] - tile.centerX;
      const ly = b.footprint[i][1] - tile.centerZ;
      if (i === 0) {
        shape.moveTo(lx, ly);
      } else {
        shape.lineTo(lx, ly);
      }
    }
    shape.closePath();

    if (b.holes && b.holes.length > 0) {
      for (const hole of b.holes) {
        if (hole.length < 3) continue;
        const holePath = new THREE.Path();
        for (let i = 0; i < hole.length; i++) {
          const hx = hole[i][0] - tile.centerX;
          const hy = hole[i][1] - tile.centerZ;
          if (i === 0) {
            holePath.moveTo(hx, hy);
          } else {
            holePath.lineTo(hx, hy);
          }
        }
        holePath.closePath();
        shape.holes.push(holePath);
      }
    }

    const extrudeGeo = new THREE.ExtrudeGeometry(shape, {
      depth: b.height,
      bevelEnabled: false,
      curveSegments: 1,
    });

    // Rotate from XY+Z(extrude) to XZ+Y(up): rotateX(-PI/2) maps +Y -> -Z (North!) and +Z -> +Y (Up!)
    extrudeGeo.rotateX(-Math.PI / 2);
    extrudeGeo.translate(0, b.baseElevation - globalOriginY, 0);

    // Ensure non-indexed or consistent attributes before merge
    const nonIndexed = extrudeGeo.index ? extrudeGeo.toNonIndexed() : extrudeGeo;
    if (nonIndexed !== extrudeGeo) extrudeGeo.dispose();

    const vertCount = nonIndexed.attributes.position.count;
    const baseElevAttr = new Float32Array(vertCount).fill(b.baseElevation);
    const buildingIdxAttr = new Float32Array(vertCount).fill(validBuildings.length);
    const floodedAttr = new Float32Array(vertCount).fill(0);

    nonIndexed.setAttribute('aBaseElevation', new THREE.BufferAttribute(baseElevAttr, 1));
    nonIndexed.setAttribute('aBuildingIndex', new THREE.BufferAttribute(buildingIdxAttr, 1));
    nonIndexed.setAttribute('aFlooded', new THREE.BufferAttribute(floodedAttr, 1));

    // Base color per category (warm Parisian limestone / ERP tint)
    const baseColor = new THREE.Color(
      b.category === 'erp' ? 0xd8c8a8 : b.category === 'commercial' ? 0xcfd4d8 : 0xe5dfd3,
    );
    const colors = new Float32Array(vertCount * 3);
    for (let v = 0; v < vertCount; v++) {
      colors[v * 3] = baseColor.r;
      colors[v * 3 + 1] = baseColor.g;
      colors[v * 3 + 2] = baseColor.b;
    }
    nonIndexed.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    geometries.push(nonIndexed);
    validBuildings.push(b);
  }

  if (geometries.length === 0) {
    return { mesh: null, buildings: [] };
  }

  const merged = mergeGeometries(geometries, false);
  for (const g of geometries) g.dispose();

  if (!merged) {
    return { mesh: null, buildings: [] };
  }

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.08,
  });

  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aFlooded;\nvarying float vFlooded;',
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFlooded = aFlooded;',
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vFlooded;',
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (vFlooded > 0.5) {
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.88, 0.14, 0.18), 0.78);
        }`,
      );
  };

  const mesh = new THREE.Mesh(merged, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = `buildings_${tile.id}`;

  return { mesh, buildings: validBuildings };
}

/**
 * Update the `aFlooded` BufferAttribute on a merged buildings mesh without rebuilding geometry.
 */
export function updateBuildingsFloodAttribute(
  mesh: THREE.Mesh,
  floodedByBuilding: boolean[],
): void {
  const geo = mesh.geometry;
  const idxAttr = geo.getAttribute('aBuildingIndex') as THREE.BufferAttribute | undefined;
  const floodedAttr = geo.getAttribute('aFlooded') as THREE.BufferAttribute | undefined;
  if (!idxAttr || !floodedAttr) return;

  const arr = floodedAttr.array as Float32Array;
  const idxArr = idxAttr.array as Float32Array;
  for (let i = 0; i < arr.length; i++) {
    const bIdx = idxArr[i];
    arr[i] = floodedByBuilding[bIdx] ? 1 : 0;
  }
  floodedAttr.needsUpdate = true;
}
