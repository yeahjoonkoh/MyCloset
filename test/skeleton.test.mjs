// Joint math check: node test/skeleton.test.mjs  (exit code 1 on failure)
// 1. bodies.json rest heads match the GLB joints (node translations, inverse bind matrices).
// 2. jointHeads() = rest head + sum of weighted deltas (linearity, _min/_max by sign).
// 3. Inverse bind consistency: with every rotation identity, the three.js skinned vertex positions
//    equal the morphed rest positions (sample of vertices), for several solved bodies.
// 4. Idle / walk / run / dance (animations_mixamo.glb, per-sex clips) with the Hips remap + grounding:
//    lowest foot vertex stays near the floor.
// 5. Clip file: every picker type resolves for both sexes, loops close (first key == last key).
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { prepareSkeleton, jointHeads, localPositions, applyJoints } = await mod('skeleton.js');
const { prepareBody, solveBody } = await mod('solver.js');
const { estimate } = await mod('estimator.js');
const { Animator, ANIM_FILE, CLIP_NAMES, CLIPS, clipName } = await mod('animation.js');
const { clearanceAngles } = await mod('clearance.js');
const json = (n) => JSON.parse(readFileSync(`${root}/public/mannequin/${n}`));
const bodies = json('bodies.json');
const est = json('estimator.json');
const glb = async (n) => {
  const b = readFileSync(`${root}/public/mannequin/${n}`);
  return new GLTFLoader().parseAsync(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), '');
};
const anim = await glb(ANIM_FILE);
const sourceLocal = Object.fromEntries(anim.parser.json.nodes.map((n) => [n.name, n.translation ?? [0, 0, 0]]));
const extras = anim.parser.json.asset.extras;

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };

// 5. clip file
check(CLIP_NAMES.every((n) => anim.animations.some((a) => a.name === n)), `${ANIM_FILE}: clips ${CLIP_NAMES.join(', ')}`);
check(CLIPS.every((c) => ['female', 'male'].every((s) => anim.animations.some((a) => a.name === clipName(c.id, s)))), 'every picker type resolves for both sexes');
for (const a of anim.animations) {
  let e = 0;
  for (const t of a.tracks) {
    const v = t.values;
    const n = t.getValueSize();
    const last = v.length - n;
    if (n === 4) e = Math.max(e, 1 - Math.abs(v[0] * v[last] + v[1] * v[last + 1] + v[2] * v[last + 2] + v[3] * v[last + 3]));
    else for (let k = 0; k < n; k++) e = Math.max(e, Math.abs(v[k] - v[last + k]));
  }
  check(e < 1e-6, `${a.name}: first key == last key (${e.toExponential(1)}), ${a.duration.toFixed(2)} s, rest ${extras.clips[a.name]?.rest}`);
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

for (const sex of ['female', 'male']) {
  const body = bodies.bodies[sex];
  const skel = prepareSkeleton(body);
  const model = prepareBody(body);
  const gltf = await glb(body.model);
  let mesh;
  gltf.scene.traverse((o) => { if (o.isSkinnedMesh) mesh = o; });
  const keyNames = model.keys.flatMap((k) => [k.min, k.max]);
  check(keyNames.every((k) => k in mesh.morphTargetDictionary), `${sex}: ${keyNames.length} morph keys in GLB`);
  check(keyNames.every((k) => skel.deltas[k]?.length === skel.names.length), `${sex}: keyJointDeltas for every key`);

  // 1. rest heads vs GLB
  const local0 = localPositions(skel, skel.heads);
  let e1 = 0;
  let e2 = 0;
  mesh.skeleton.bones.forEach((bone, i) => {
    const b = skel.index.get(bone.name);
    e1 = Math.max(e1, dist(bone.position.toArray(), local0[b]));
    const ibm = mesh.skeleton.boneInverses[i].elements;
    e2 = Math.max(e2, dist([ibm[12], ibm[13], ibm[14]], skel.heads[b].map((x) => -x)));
  });
  check(e1 < 2e-5 && e2 < 2e-5, `${sex}: GLB joints = bodies.json heads (translation err ${e1.toExponential(1)} m, IBM err ${e2.toExponential(1)} m)`);

  // 2. linearity of jointHeads
  const k0 = keyNames[keyNames.length - 1];
  const h1 = jointHeads(skel, { [k0]: 0.5 });
  let e3 = 0;
  h1.forEach((h, b) => { e3 = Math.max(e3, dist(h, skel.heads[b].map((x, c) => x + 0.5 * skel.deltas[k0][b][c]))); });
  check(e3 < 1e-12, `${sex}: jointHeads(${k0} 0.5) = head + 0.5 delta`);

  // 3. skinned rest = morphed rest, for several bodies
  const sl = Object.fromEntries(body.sliders.map((s) => [s.id, s]));
  const d = est.defaults[sex];
  const [wlo, whi] = est.inputRange[sex].weightKg;
  const cases = [
    ['default', d.heightCm, estimate(est, sex, body, d.heightCm, d.weightKg).values],
    ['heavy', d.heightCm, estimate(est, sex, body, d.heightCm, whi).values],
    ['slim tall', sl.height.max, estimate(est, sex, body, sl.height.max, wlo).values],
    ['long legs', d.heightCm, { ...model.basis, legLength: sl.legLength.max }],
    ['short legs + long arms', d.heightCm, { ...model.basis, legLength: sl.legLength.min, armLength: sl.armLength.max }],
  ];
  const group = new THREE.Group();
  group.add(gltf.scene);
  const animator = new Animator({ animations: anim.animations, hipsRest: extras.hipsRest, names: skel.names, sourceLocal,
    restSkeletons: extras.restSkeletons, clipInfo: extras.clips });
  animator.setSex(sex);
  animator.attach(mesh);
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const feet = [];
  for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    if (mesh.geometry.attributes.position.getY(i) < 0.12) feet.push(i);
  }
  for (const [name, h, values] of cases) {
    const sol = solveBody(model, h, values);
    for (const [k, w] of Object.entries(sol.influences)) mesh.morphTargetInfluences[mesh.morphTargetDictionary[k]] = w;
    const heads = jointHeads(skel, sol.influences);
    applyJoints(mesh, skel, heads);
    group.scale.setScalar(sol.scale);
    for (const b of mesh.skeleton.bones) b.quaternion.identity();
    group.updateMatrixWorld(true);
    let err = 0;
    let minY = Infinity;
    for (let i = 0; i < mesh.geometry.attributes.position.count; i += 23) {
      mesh.getVertexPosition(i, v1);
      THREE.Mesh.prototype.getVertexPosition.call(mesh, i, v2);
      err = Math.max(err, v1.distanceTo(v2));
    }
    for (const i of feet) { THREE.Mesh.prototype.getVertexPosition.call(mesh, i, v2); minY = Math.min(minY, v2.y); }
    check(err < 1e-6, `${sex} ${name}: skinned rest = morphed rest (max ${err.toExponential(1)} m over sampled verts), soles ${(minY * 100).toFixed(2)} cm`);

    // 4. clips: lowest foot point over the cycle (world cm, includes the root scale)
    const m1 = Object.fromEntries(model.ids.map((id) => [id, sol.predicted[id] / sol.scale]));
    animator.setBody(heads[skel.index.get('Hips')], clearanceAngles(model.basis, m1));
    const out = [];
    for (const clip of ['idle', 'walk', 'run', 'dance']) {
      const dur = animator.clips[clipName(clip, sex)].duration;
      let lo = Infinity;
      let hi = -Infinity;
      for (let f = 0; f < 24; f++) {
        animator.seek(clip, (f / 24) * dur);
        group.updateMatrixWorld(true);
        let low = Infinity;
        for (const i of feet) { mesh.getVertexPosition(i, v1); low = Math.min(low, v1.applyMatrix4(mesh.matrixWorld).y); }
        lo = Math.min(lo, low);
        hi = Math.max(hi, low);
      }
      out.push(`${clip} ${(lo * 100).toFixed(1)}..${(hi * 100).toFixed(1)}`);
      check(lo > -0.015 && (clip === 'run' || clip === 'dance' || hi < 0.015), `${sex} ${name}: lowest foot point ${clip} ${(lo * 100).toFixed(1)}..${(hi * 100).toFixed(1)} cm`);
    }
    animator.seek(null);
  }
}
console.log(fails ? `FAILURES: ${fails}` : 'ALL PASS');
process.exitCode = fails ? 1 : 0;
