// Node helper for the cloth tests: load a GLB body, solve it and return the morphed rest mesh in
// the same form the page hands to the garment code (rest / normals / heads / scale / skin data).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export async function bodyLoader(root) {
  const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
  const { prepareBody, solveBody } = await mod('solver.js');
  const { estimate } = await mod('estimator.js');
  const { prepareSkeleton, jointHeads } = await mod('skeleton.js');
  const json = (p) => JSON.parse(readFileSync(`${root}/public/${p}`));
  const bodies = json('mannequin/bodies.json'), est = json('mannequin/estimator.json');
  const garment = json('garments/tshirt.json');
  const meshes = {};
  async function load(sex) {
    if (meshes[sex]) return meshes[sex];
    const b = readFileSync(`${root}/public/mannequin/${sex}.glb`);
    const g = await new GLTFLoader().parseAsync(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), '');
    let mesh = null;
    g.scene.traverse((o) => { if (o.isMesh && o.morphTargetDictionary && !mesh) mesh = o; });
    return (meshes[sex] = mesh);
  }
  /** { sex, h, w, manual } -> body inputs for the cloth / garment code. */
  async function body(sex, h, w, manual = {}) {
    const mesh = await load(sex);
    const B = bodies.bodies[sex], model = prepareBody(B);
    const values = { ...estimate(est, sex, B, h, w).values, ...manual };
    const sol = solveBody(model, h, values);
    const geo = mesh.geometry, n = geo.attributes.position.count;
    const rest = Float32Array.from(geo.attributes.position.array), normals = Float32Array.from(geo.attributes.normal.array);
    for (const [name, wt] of Object.entries(sol.influences)) {
      if (!wt) continue;
      const k = mesh.morphTargetDictionary[name];
      const dp = geo.morphAttributes.position[k].array, dn = geo.morphAttributes.normal[k].array;
      for (let i = 0; i < 3 * n; i++) { rest[i] += wt * dp[i]; normals[i] += wt * dn[i]; }
    }
    for (let i = 0; i < 3 * n; i += 3) { const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]); normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l; }
    const skel = prepareSkeleton(B);
    const hd = jointHeads(skel, sol.influences);
    return {
      sex, solution: sol, rest, normals, index: geo.index.array, scale: sol.scale,
      heads: Object.fromEntries(skel.names.map((nm, i) => [nm, hd[i]])),
      skinIndex: geo.attributes.skinIndex.array, skinWeight: geo.attributes.skinWeight.array,
      boneNames: mesh.skeleton.bones.map((x) => x.name), landmarks: B.landmarks, basePos: geo.attributes.position.array,
      mesh, model, skel, // (bench SOFT=1: soft-tissue region weights)
    };
  }
  return { body, garment, bodies, est };
}
