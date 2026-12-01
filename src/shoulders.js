// Shoulder width as it is defined (bideltoid breadth, ANSUR II): the greatest breadth across the
// deltoids of a person standing with the arms hanging. The body is built and calibrated in an A-pose,
// where the same band also catches the raised upper arms: 3 - 4 cm more than the hanging breadth, so
// a body solved to "51 cm" had 47.7 cm shoulders (user, 2026-12-01: "male shoulders are too narrow";
// both sexes were). This measures the hanging breadth on the morphed rest mesh: the arm chains are
// turned about the shoulder joints until the upper arms point straight down (the same linear blend
// the rig does), then the x extent of the band from the joint to 12 cm below it is taken.

import * as THREE from 'three';

const BAND = [-0.12, 0.01]; // metres relative to the shoulder joint height
const _d = new THREE.Vector3(), _down = new THREE.Vector3(0, -1, 0), _q = new THREE.Quaternion(), _p = new THREE.Vector3();
const cache = new WeakMap();

/** Hanging bideltoid breadth (cm) of the shown body. scale: root scale. null without the joints. */
export function bideltoidCm(mannequin, scale) {
  const mesh = mannequin.mesh, rest = mannequin.restPositions;
  if (!mesh || !rest) return null;
  let c = cache.get(mesh);
  if (!c) {
    const g = mesh.geometry, n = g.attributes.position.count, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
    const names = mesh.skeleton.bones.map((b) => b.name);
    const chain = [/^Left(Arm|ForeArm|Hand)/, /^Right(Arm|ForeArm|Hand)/].map((re) => names.map((nm) => re.test(nm)));
    c = [new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) {
      const b = si.getComponent(i, k), w = sw.getComponent(i, k);
      if (chain[0][b]) c[0][i] += w; else if (chain[1][b]) c[1][i] += w;
    }
    cache.set(mesh, c);
  }
  const J = [mannequin.head('LeftArm'), mannequin.head('RightArm')], E = [mannequin.head('LeftForeArm'), mannequin.head('RightForeArm')];
  if (!J[0] || !J[1] || !E[0] || !E[1]) return null;
  const Q = [0, 1].map((s) => new THREE.Quaternion().setFromUnitVectors(_d.set(E[s][0] - J[s][0], E[s][1] - J[s][1], E[s][2] - J[s][2]).normalize(), _down));
  const jy = 0.5 * (J[0][1] + J[1][1]), n = rest.length / 3;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    let x = rest[3 * i], y = rest[3 * i + 1];
    for (let s = 0; s < 2; s++) {
      const w = c[s][i];
      if (!(w > 0)) continue;
      _p.set(x - J[s][0], y - J[s][1], rest[3 * i + 2] - J[s][2]).applyQuaternion(_q.copy(Q[s]));
      x += w * (J[s][0] + _p.x - x); y += w * (J[s][1] + _p.y - y);
    }
    if (y < jy + BAND[0] || y > jy + BAND[1]) continue;
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  return hi > lo ? (hi - lo) * 100 * scale : null;
}
