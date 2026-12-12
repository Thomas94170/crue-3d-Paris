import './style.css';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { TileManifest } from './types/tiles';
import { TileManager } from './scene/TileManager';
import { CopcTileManager } from './lidar/CopcTileManager';
import { lambert93ToLocal, localToLambert93 } from './geo/projection';
import { MiniMap2D } from './ui/MiniMap2D';
import { createWaterPlane } from './scene/WaterPlane';
import { updateBuildingsFloodAttribute } from './scene/BuildingsLayer';
import {
  buildingCentroid,
  computeConnectedFloodGrid,
  isLambertPointFlooded,
} from './simulation/floodPropagation';
import { computeFloodKPI } from './simulation/floodKPI';
import type { BuildingFeature } from './types/tiles';

interface CameraTransition {
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startCam: THREE.Vector3;
  endCam: THREE.Vector3;
  startTime: number;
  durationMs: number;
}

async function bootstrap(): Promise<void> {
  const appEl = document.getElementById('app') as HTMLDivElement;
  const canvas = document.getElementById('scene-canvas') as HTMLCanvasElement;
  const statusEl = document.getElementById('hud-status') as HTMLSpanElement;
  const waterSlider = document.getElementById('water-slider') as HTMLInputElement;
  const waterLevelLabel = document.getElementById('water-level-label') as HTMLElement;
  const kpiBuildingsEl = document.getElementById('kpi-buildings') as HTMLElement;
  const kpiAreaEl = document.getElementById('kpi-area') as HTMLElement;
  const kpiDwellingsEl = document.getElementById('kpi-dwellings') as HTMLElement;
  const kpiDepthEl = document.getElementById('kpi-depth') as HTMLElement;
  const tooltipEl = document.getElementById('building-tooltip') as HTMLDivElement;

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
  controls.screenSpacePanning = false;
  controls.minDistance = 30;
  controls.maxDistance = 1200;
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

  const copcGroup = new THREE.Group();
  scene.add(copcGroup);

  const waterPlane = createWaterPlane();
  scene.add(waterPlane.mesh);

  const manifestRes = await fetch('/tiles/manifest.json');
  const manifest: TileManifest = await manifestRes.json();

  let waterRiseMeters = 0;
  let activeTransition: CameraTransition | null = null;
  const meshToBuildingMap = new Map<
    THREE.Mesh,
    { buildings: BuildingFeature[]; flooded: boolean[] }
  >();

  const updateFloodSimulation = (): void => {
    const loaded = tileManager.getLoadedTiles();
    const waterNgf = manifest.riverBaseElevation + waterRiseMeters;
    waterPlane.setRise(waterRiseMeters);

    const grid = computeConnectedFloodGrid(
      loaded.map((t) => t.data),
      waterNgf,
      manifest.globalOriginX,
      manifest.globalOriginZ,
    );

    const allBuildings: BuildingFeature[] = [];
    const allFlooded: boolean[] = [];
    meshToBuildingMap.clear();

    for (const tile of loaded) {
      if (!tile.buildingsMesh) continue;
      const flags = tile.buildings.map((b) => {
        if (!grid || waterRiseMeters <= 0) return false;
        const [cx, cy] = buildingCentroid(b);
        return b.baseElevation < waterNgf && isLambertPointFlooded(grid, cx, cy);
      });
      updateBuildingsFloodAttribute(tile.buildingsMesh, flags);
      meshToBuildingMap.set(tile.buildingsMesh, {
        buildings: tile.buildings,
        flooded: flags,
      });
      allBuildings.push(...tile.buildings);
      allFlooded.push(...flags);
    }

    const kpi = computeFloodKPI(allBuildings, allFlooded, waterNgf);
    kpiBuildingsEl.textContent = kpi.affectedBuildings.toLocaleString('fr-FR');
    kpiAreaEl.textContent = `${kpi.floodedGroundAreaM2.toLocaleString('fr-FR')} m²`;
    kpiDwellingsEl.textContent = `${kpi.estimatedDwellings.toLocaleString('fr-FR')} / ${kpi.affectedErp}`;
    kpiDepthEl.textContent = `${kpi.maxWaterDepthM.toFixed(2)} m`;
  };

  const syncMiniMap = (): void => {
    const abs = localToLambert93(
      controls.target.x,
      controls.target.z,
      manifest.globalOriginX,
      manifest.globalOriginZ,
      tileManager.floatingOriginX,
      tileManager.floatingOriginZ,
    );
    const footprints = [
      ...tileManager.getActiveFootprints(),
      ...copcTileManager.getActiveFootprints(),
    ];
    miniMap.setState(abs.x, abs.y, footprints);
    miniMap.renderIfDirty();
  };

  const updateHudStatus = (): void => {
    const stats = tileManager.getStats();
    const copcCount = copcTileManager.getLoadedTiles().length;
    const ha = (stats.coveredAreaM2 / 10000).toFixed(1);
    statusEl.textContent = `${stats.loadedTiles} tuiles • ${copcCount} COPC • ${stats.totalBuildings} bât. • ${ha} ha`;
    updateFloodSimulation();
    syncMiniMap();
  };

  waterSlider.addEventListener('input', () => {
    waterRiseMeters = parseFloat(waterSlider.value);
    waterLevelLabel.textContent = `+${waterRiseMeters.toFixed(1)} m`;
    updateFloodSimulation();
  });

  const shiftTransition = (dx: number, dz: number): void => {
    if (activeTransition) {
      activeTransition.startTarget.x -= dx;
      activeTransition.startTarget.z -= dz;
      activeTransition.endTarget.x -= dx;
      activeTransition.endTarget.z -= dz;
      activeTransition.startCam.x -= dx;
      activeTransition.startCam.z -= dz;
      activeTransition.endCam.x -= dx;
      activeTransition.endCam.z -= dz;
    }
  };

  const tileManager = new TileManager(
    manifest,
    tilesGroup,
    undefined,
    updateHudStatus,
    (dx, dz) => {
      shiftTransition(dx, dz);
      // Keep CopcTileManager floatingOffset synchronized with TileManager
      copcTileManager.floatingOffset.x = tileManager.floatingOriginX;
      copcTileManager.floatingOffset.z = tileManager.floatingOriginZ;
      for (const t of copcTileManager.getLoadedTiles()) {
        t.points.position.x -= dx;
        t.points.position.z -= dz;
      }
    },
  );

  const copcTileManager = new CopcTileManager({
    originLambertX: manifest.globalOriginX,
    originLambertY: manifest.globalOriginZ,
    rootGroup: copcGroup,
    onTilesChanged: updateHudStatus,
  });
  copcTileManager.referenceMinZ = manifest.globalOriginY;

  const updateAllTileManagers = async (): Promise<void> => {
    await tileManager.update(camera, controls.target);

    // Check if camera target is near/outside the static manifest grid -> stream IGN COPC LiDAR HD
    const abs = localToLambert93(
      controls.target.x,
      controls.target.z,
      manifest.globalOriginX,
      manifest.globalOriginZ,
      tileManager.floatingOriginX,
      tileManager.floatingOriginZ,
    );
    const ix = Math.round((abs.x - manifest.globalOriginX) / manifest.tileSize);
    const iz = Math.round((manifest.globalOriginZ - abs.y) / manifest.tileSize);
    const halfGrid = Math.floor(manifest.gridCols / 2);

    if (Math.abs(ix) >= halfGrid || Math.abs(iz) >= halfGrid) {
      copcTileManager.floatingOffset.x = tileManager.floatingOriginX;
      copcTileManager.floatingOffset.z = tileManager.floatingOriginZ;
      copcTileManager.update(camera, controls.target);
    }
  };

  const miniMap = new MiniMap2D({
    container: appEl,
    onClick: (lambertX, lambertY) => {
      if (!Number.isFinite(lambertX) || !Number.isFinite(lambertY)) return;

      const destLocal = lambert93ToLocal(
        lambertX,
        lambertY,
        manifest.globalOriginX,
        manifest.globalOriginZ,
        tileManager.floatingOriginX,
        tileManager.floatingOriginZ,
      );
      const offset = camera.position.clone().sub(controls.target);
      const endTarget = new THREE.Vector3(destLocal.x, controls.target.y, destLocal.z);
      activeTransition = {
        startTarget: controls.target.clone(),
        endTarget,
        startCam: camera.position.clone(),
        endCam: endTarget.clone().add(offset),
        startTime: performance.now(),
        durationMs: 650,
      };
    },
  });

  controls.addEventListener('start', () => {
    activeTransition = null;
  });

  await updateAllTileManagers();
  updateHudStatus();

  let lastUpdateMs = 0;
  controls.addEventListener('change', () => {
    syncMiniMap();
    const now = performance.now();
    if (now - lastUpdateMs > 120) {
      lastUpdateMs = now;
      void updateAllTileManagers();
    }
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const categoryLabels: Record<BuildingFeature['category'], string> = {
    residential: 'Logement',
    erp: 'ERP (Équipement public)',
    commercial: 'Commerce / Bureaux',
    other: 'Autre',
  };

  canvas.addEventListener('pointermove', (e: PointerEvent) => {
    pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
    pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    const meshes = Array.from(meshToBuildingMap.keys());
    const hits = raycaster.intersectObjects(meshes, false);
    if (hits.length === 0 || !hits[0].face) {
      tooltipEl.classList.add('hidden');
      return;
    }

    const hitMesh = hits[0].object as THREE.Mesh;
    const entry = meshToBuildingMap.get(hitMesh);
    const idxAttr = hitMesh.geometry.getAttribute('aBuildingIndex') as
      | THREE.BufferAttribute
      | undefined;
    if (!entry || !idxAttr) {
      tooltipEl.classList.add('hidden');
      return;
    }

    const bIdx = idxAttr.getX(hits[0].face.a);
    const b = entry.buildings[bIdx];
    if (!b) {
      tooltipEl.classList.add('hidden');
      return;
    }

    const isFlooded = entry.flooded[bIdx];
    const waterNgf = manifest.riverBaseElevation + waterRiseMeters;
    const depth = isFlooded ? Math.max(0, waterNgf - b.baseElevation) : 0;

    tooltipEl.innerHTML = `
      <strong>${b.name ?? `Bâtiment ${b.id}`}</strong><br/>
      Type : ${categoryLabels[b.category]}<br/>
      Altitude base : ${b.baseElevation.toFixed(1)} m NGF (${b.levels} niv.)<br/>
      Statut : ${
        isFlooded
          ? `<span style="color:#f87171;font-weight:600">Inondé (+${depth.toFixed(2)} m)</span>`
          : `<span style="color:#4ade80">Hors d’eau</span>`
      }
    `;
    tooltipEl.style.left = `${e.clientX + 14}px`;
    tooltipEl.style.top = `${e.clientY + 14}px`;
    tooltipEl.classList.remove('hidden');
  });

  canvas.addEventListener('pointerleave', () => {
    tooltipEl.classList.add('hidden');
  });

  window.addEventListener('beforeunload', () => {
    miniMap.dispose();
    waterPlane.dispose();
    tileManager.dispose();
    copcTileManager.dispose();
  });

  const clock = new THREE.Clock();

  function animate(): void {
    requestAnimationFrame(animate);
    waterPlane.update(clock.getElapsedTime(), controls.target.x, controls.target.z);

    if (activeTransition) {
      const t = Math.min(
        1,
        (performance.now() - activeTransition.startTime) / activeTransition.durationMs,
      );
      const ease = 1 - Math.pow(1 - t, 3);
      controls.target.lerpVectors(
        activeTransition.startTarget,
        activeTransition.endTarget,
        ease,
      );
      camera.position.lerpVectors(
        activeTransition.startCam,
        activeTransition.endCam,
        ease,
      );
      const now = performance.now();
      if (now - lastUpdateMs > 120) {
        lastUpdateMs = now;
        void updateAllTileManagers();
      }
      if (t >= 1) {
        activeTransition = null;
        void updateAllTileManagers();
      }
    }

    controls.update();
    syncMiniMap();
    renderer.render(scene, camera);
  }
  animate();
}

bootstrap().catch((err) => {
  console.error(err);
});
