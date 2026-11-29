// Renderer, lights, floor, camera + OrbitControls, and camera framing.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const BACKGROUND = 0xf3f3f1;
const FOV = 30;

export function createScene(viewport) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  viewport.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.22;
  pmrem.dispose();

  // Soft studio lighting: a high key light from front-right casts the shadow, a weaker fill from
  // the left keeps the shadow side readable, a rim light from behind separates the silhouette, and
  // a hemisphere light adds a faint sky/ground gradient so the form reads top to bottom.
  const key = new THREE.DirectionalLight(0xffffff, 2.4);
  key.position.set(2.6, 3.2, 1.9);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  Object.assign(key.shadow.camera, { left: -1.4, right: 1.4, top: 2.6, bottom: -0.6, near: 0.5, far: 9 });
  const fill = new THREE.DirectionalLight(0xf4f6ff, 0.35);
  fill.position.set(-2.8, 1.6, 1.4);
  const rim = new THREE.DirectionalLight(0xffffff, 0.9);
  rim.position.set(-0.8, 2.8, -3.2);
  const hemi = new THREE.HemisphereLight(0xffffff, 0xbdbdb6, 0.3);
  scene.add(key, fill, rim, hemi);

  // Floor: shadow catcher + light grey grid.
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(6, 64),
    new THREE.MeshStandardMaterial({ color: 0xe9e9e6, roughness: 1, metalness: 0 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const grid = new THREE.GridHelper(8, 32, 0xc8c8c4, 0xd8d8d4);
  grid.position.y = 0.001;
  scene.add(grid);

  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 50);
  camera.position.set(1.2, 1.4, 5.2);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.target.set(0, 0.9, 0);
  controls.minDistance = 1;
  controls.maxDistance = 10;
  controls.maxPolarAngle = Math.PI * 0.55;
  controls.update();

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = viewport;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(viewport);
  resize();

  /**
   * Frame a standing body of `heightM` metres: orbit target at mid-body, distance so the whole
   * body (plus margin) fits the vertical and horizontal field of view. Keeps the view direction.
   */
  function frame(heightM) {
    const vHalf = THREE.MathUtils.degToRad(FOV / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
    // Vertical extent: a little below the soles up to the hands of the arm-raise clip (~1.25 H).
    const half = (heightM * 1.31) / 2;
    const dist = Math.max(half / Math.tan(vHalf), (0.45 * heightM) / Math.tan(hHalf));
    const dir = camera.position.clone().sub(controls.target).normalize();
    controls.target.set(0, heightM * 0.6, 0);
    camera.position.copy(controls.target).addScaledVector(dir, dist);
    controls.update();
  }

  return { renderer, scene, camera, controls, frame };
}
