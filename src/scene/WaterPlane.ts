import * as THREE from 'three';

export interface WaterPlaneController {
  mesh: THREE.Mesh;
  update: (elapsedSeconds: number, centerX: number, centerZ: number) => void;
  setRise: (riseMeters: number) => void;
  dispose: () => void;
}

export function createWaterPlane(): WaterPlaneController {
  const geo = new THREE.PlaneGeometry(2400, 2400, 64, 64);
  geo.rotateX(-Math.PI / 2);

  const uniforms = {
    uTime: { value: 0 },
    uDeepColor: { value: new THREE.Color(0x0c4a6e) },
    uShallowColor: { value: new THREE.Color(0x0284c7) },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vWorldPos;
      varying float vWave;

      void main() {
        vec3 pos = position;
        float wave = sin(pos.x * 0.06 + uTime * 1.4) * 0.08
                   + cos(pos.z * 0.08 - uTime * 1.1) * 0.06;
        pos.y += wave;
        vWave = wave;
        vWorldPos = pos.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uDeepColor;
      uniform vec3 uShallowColor;
      varying vec2 vWorldPos;
      varying float vWave;

      void main() {
        float mixFactor = clamp(0.45 + vWave * 3.5, 0.0, 1.0);
        vec3 col = mix(uDeepColor, uShallowColor, mixFactor);
        gl_FragColor = vec4(col, 0.62);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'water_plane';
  mesh.renderOrder = 2;

  return {
    mesh,
    update(elapsedSeconds: number, centerX: number, centerZ: number): void {
      uniforms.uTime.value = elapsedSeconds;
      mesh.position.x = centerX;
      mesh.position.z = centerZ;
    },
    setRise(riseMeters: number): void {
      mesh.position.y = riseMeters;
    },
    dispose(): void {
      geo.dispose();
      mat.dispose();
    },
  };
}
