// Node helper: the page's own clip playback (src/animation.js Animator on animations_mixamo.glb) on a
// body from test/lib/body.mjs -> skinning matrices in cm, row-major 3x4 per bone in skin-index order
// (the layout liveClient.js sends to the worker). Used by test/lib/bench.mjs.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export async function clipPlayer(root, L, body, { arm = 0, leg = 0 } = {}) {
  const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
  const { Animator, ANIM_FILE } = await mod('animation.js');
  const { prepareSkeleton, applyJoints } = await mod('skeleton.js');
  const buf = readFileSync(`${root}/public/mannequin/${ANIM_FILE}`);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), '');
  const extras = gltf.parser.json.asset?.extras ?? {};
  const names = [...new Set(['female', 'male'].flatMap((s) => L.bodies.bodies[s].skeleton.bones.map((b) => b.name)))];
  const hipsRest = extras.hipsRest ?? gltf.scene.getObjectByName('Hips').position.toArray();
  const sourceLocal = Object.fromEntries(names.map((n) => [n, gltf.scene.getObjectByName(n)?.position.toArray()]).filter(([, p]) => p));
  const animator = new Animator({ animations: gltf.animations, hipsRest, names, sourceLocal, restSkeletons: extras.restSkeletons ?? {}, clipInfo: extras.clips ?? {} });
  animator.setSex?.(body.sex);
  animator.sex = body.sex;
  const skel = prepareSkeleton(L.bodies.bodies[body.sex]);
  const bn = body.boneNames, nb = bn.length;
  const bones = bn.map((n) => Object.assign(new THREE.Bone(), { name: n }));
  const rootG = new THREE.Group();
  bn.forEach((n, i) => { const p = skel.parents[skel.index.get(n)]; const pi = p >= 0 ? bn.indexOf(skel.names[p]) : -1; (pi >= 0 ? bones[pi] : rootG).add(bones[i]); });
  const inv = bn.map(() => new THREE.Matrix4());
  const heads = skel.names.map((n) => body.heads[n]);
  applyJoints({ skeleton: { bones, boneInverses: inv } }, skel, heads);
  animator.attach({ skeleton: { bones } });
  animator.setBody(body.heads.Hips, { arm, leg }, { blend: false });
  const k = 100 * body.scale, m = new THREE.Matrix4();
  const read = (B) => {
    rootG.updateMatrixWorld(true);
    for (let i = 0; i < nb; i++) {
      m.multiplyMatrices(bones[i].matrixWorld, inv[i]);
      const e = m.elements, o = 12 * i;
      B[o] = e[0]; B[o + 1] = e[4]; B[o + 2] = e[8]; B[o + 3] = e[12] * k;
      B[o + 4] = e[1]; B[o + 5] = e[5]; B[o + 6] = e[9]; B[o + 7] = e[13] * k;
      B[o + 8] = e[2]; B[o + 9] = e[6]; B[o + 10] = e[10]; B[o + 11] = e[14] * k;
    }
    return B;
  };
  return {
    animator, nb, bones,
    select(id, opt) { animator.select(id, opt); },
    /** Advance dt s (cross-fades included) and write the pose into B. */
    step(dt, B) { animator.update(dt); return read(B); },
  };
}

/**
 * Live-cloth rig as the page builds it (worker.js liveStart), for the bench-like tools: body, settled
 * drape, collider, LiveSim and the clip player. { root, garment (JSON), size, sex, h, kg, opt (LiveSim
 * options), coll (Collider options), arm, leg } -> { L, b, inp, J, R, x0, heads, coll, skin, sim, P, B }.
 */
export async function liveRig({ root, garment, size, sex = 'female', h = 163, kg = 68, opt = {}, coll: collOpt = {}, arm = null, leg = 0, manual = {} }) {
  const mod = (p) => import(pathToFileURL(`${root}/${p}`).href);
  const { bodyLoader } = await mod('test/lib/body.mjs');
  const { prepareShape, prepareBodyFit } = await mod('src/garmentMesh.js');
  const { clothBodyInput } = await mod('src/cloth/bodyInput.js');
  const { DrapeJob } = await mod('src/cloth/job.js');
  const { clothSkin } = await mod('src/cloth/skinWeights.js');
  const { Collider, colliderOptions } = await mod('src/cloth/collider.js');
  const { LiveSim } = await mod('src/cloth/live.js');
  const { SkinFold } = await mod('src/cloth/fold.js');
  const L = await bodyLoader(root);
  const b = await L.body(sex, h, kg, manual);
  const S = prepareShape(b), F = prepareBodyFit(S, b);
  if (size === 'auto') { const { pickSize } = await mod('test/lib/bottoms.mjs'); size = pickSize(garment, clothBodyInput(S, F, { ...b, garment, size: garment.defaultSize ?? 'M' }).B.girth); } // a bottom: the test's size rule
  const inp = clothBodyInput(S, F, { ...b, garment, size });
  const J = new DrapeJob({ garment, size, h: 2, body: { ...inp, key: `rig${sex}${h}${kg}${garment.id}` } });
  while (!J.done) J.advance(10);
  const R = J.finish();
  const x0 = Float32Array.from(R.x);
  const k = 100 * b.scale, heads = new Float32Array(3 * b.boneNames.length);
  b.boneNames.forEach((nm, i) => { for (let q = 0; q < 3; q++) heads[3 * i + q] = b.heads[nm][q] * k; });
  const skinB = { index: b.skinIndex, weight: b.skinWeight };
  const coll = new Collider(inp, skinB, b.boneNames, heads, { sdf: J.D.sdf, ...(colliderOptions ? colliderOptions(J.D.G) : {}), ...collOpt });
  const skin = clothSkin(R.bind, inp.tris, J.D.cloth.rep, { SI: b.skinIndex, SW: b.skinWeight, names: b.boneNames });
  const Fl = J.mesh.fields, hem = [], slot = J.D.G.pattern.family === 'bottom' ? 1 : 2;
  for (let i = 0; i < J.D.cloth.n; i++) if (Fl[4 * i + slot] < 1 && J.D.cloth.rep[i] === i) hem.push(i);
  const fold = new SkinFold(coll, inp.pos, skinB, b.boneNames, heads);
  const sim = new LiveSim(J, coll, skin, b.boneNames, { fold, u0: x0, G: J.D.G, hem: Int32Array.from(hem), arms: inp.B.arm, legs: inp.B.leg, ...opt });
  sim.adapt = false;
  const P = await clipPlayer(root, L, b, { arm: arm ?? { armRaise_female: { sides: [1.03, 1.31].map((d) => (d * Math.PI) / 180) } }, leg });
  return { L, b, inp, J, R, x0, heads, coll, skin, sim, P, B: new Float64Array(12 * P.nb), hem, size, fold, makeSim: (o = {}) => new LiveSim(J, coll, skin, b.boneNames, { fold, u0: x0, G: J.D.G, hem: Int32Array.from(hem), arms: inp.B.arm, legs: inp.B.leg, ...opt, ...o }) };
}
