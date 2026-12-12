import './style.css';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { TileManifest } from './types/tiles';
import { TileManager } from './scene/TileManager';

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
  scene.fog = new THREE.FogExp2(0x0f172a, 0.00075);

  const camera = new THREE.PerspectiveCamera(
    50,
    window.innerWidth / window.innerHeight,
    1,
    4000,
  );
  camera.position.set(0, 260, 380);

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
  dirLight.shadow.camera.far = 1400;
  const d = 500;
  dirLight.shadow.camera.left = -d;
  dirLight.shadow.camera.right = d;
  dirLight.shadow.camera.top = d;
  dirLight.shadow.camera.bottom = -d;
  scene.add(dirLight);

  const tilesGroup = new THREE.Group();
  scene.add(tilesGroup);

  const manifestRes = await fetch('/tiles/manifest.json');
  const manifest: TileManifest = await manifestRes.json();

  const updateHudStatus = (): void => {
    const stats = tileManager.getStats();
    const ha = (stats.coveredAreaM2 / 10000).toFixed(1);
    statusEl.textContent = `${stats.loadedTiles} tuiles • ${stats.totalBuildings} bât. • ${ha} ha`;
  };

  const tileManager = new TileManager(manifest, tilesGroup, undefined, updateHudStatus);
  await tileManager.update(camera, controls.target);
  updateHudStatus();

  let lastUpdateMs = 0;
  controls.addEventListener('change', () => {
    const now = performance.now();
    if (now - lastUpdateMs > 120) {
      lastUpdateMs = now;
      void tileManager.update(camera, controls.target);
    }
  });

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
