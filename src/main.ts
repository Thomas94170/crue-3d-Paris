import './style.css';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { TileData, TileManifest } from './types/tiles';
import { createTerrainMesh } from './scene/TerrainMesh';
import { createBuildingsLayer } from './scene/BuildingsLayer';
import { lambert93ToLocal } from './geo/projection';

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement;
  const statusEl = document.getElementById('hud-status') as HTMLSpanElement;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0f172a);
  scene.fog = new THREE.FogExp2(0x0f172a, 0.0008);

  const camera = new THREE.PerspectiveCamera(
    50,
    window.innerWidth / window.innerHeight,
    1,
    4000,
  );
  camera.position.set(0, 220, 320);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.maxPolarAngle = Math.PI / 2 - 0.05;
  controls.target.set(0, 0, 0);

  const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x334155, 0.85);
  scene.add(hemiLight);

  const dirLight = new THREE.DirectionalLight(0xfff7ed, 1.35);
  dirLight.position.set(180, 320, 140);
  dirLight.castShadow = true;
  dirLight.shadow.mapSize.set(2048, 2048);
  dirLight.shadow.camera.near = 10;
  dirLight.shadow.camera.far = 1200;
  const d = 400;
  dirLight.shadow.camera.left = -d;
  dirLight.shadow.camera.right = d;
  dirLight.shadow.camera.top = d;
  dirLight.shadow.camera.bottom = -d;
  scene.add(dirLight);

  // Load manifest and initial central tile (0, 0)
  const manifestRes = await fetch('/tiles/manifest.json');
  const manifest: TileManifest = await manifestRes.json();

  const centerEntry =
    manifest.tiles.find((t) => t.ix === 0 && t.iz === 0) ?? manifest.tiles[0];

  if (centerEntry) {
    const tileRes = await fetch(centerEntry.file);
    const tile: TileData = await tileRes.json();

    const tileGroup = new THREE.Group();
    const pos = lambert93ToLocal(
      tile.centerX,
      tile.centerZ,
      manifest.globalOriginX,
      manifest.globalOriginZ,
    );
    tileGroup.position.set(pos.x, 0, pos.z);

    tileGroup.add(createTerrainMesh(tile, manifest.globalOriginY));
    const { mesh: buildingsMesh, buildings } = createBuildingsLayer(
      tile,
      manifest.globalOriginY,
    );
    if (buildingsMesh) tileGroup.add(buildingsMesh);

    scene.add(tileGroup);
    statusEl.textContent = `Tuile ${tile.id} • ${buildings.length} bâtiments`;
  }

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  function animate(): void {
    requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  }
  animate();
}

bootstrap().catch((err) => {
  console.error(err);
});
