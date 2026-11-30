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
