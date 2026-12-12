import * as THREE from 'three';
import type { TileData } from '../types/tiles';

/**
 * Create a Three.js terrain mesh from a tile's MNT elevation grid.
 * The mesh is centered at (0, 0, 0) in its local tile group; the caller positions the tile group.
 */
export function createTerrainMesh(tile: TileData, globalOriginY: number): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(
    tile.tileSize,
    tile.tileSize,
    tile.cols - 1,
    tile.rows - 1,
  );
  geo.rotateX(-Math.PI / 2);

  const posAttr = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);
  const color = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const elev = tile.elevations[i] ?? globalOriginY;
    const isRiver = tile.riverMask[i] === 1;
    posAttr.setY(i, elev - globalOriginY);

    if (isRiver) {
      color.setHex(0x1f4e68);
    } else if (elev < globalOriginY + 2.5) {
      color.setHex(0x6c7a6e); // Low quays
    } else if (elev < globalOriginY + 4.5) {
      color.setHex(0x8e8d84); // Urban embankments
    } else {
      color.setHex(0xa39f93); // Higher Paris plateau
    }

    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.05,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = `terrain_${tile.id}`;
  return mesh;
}
