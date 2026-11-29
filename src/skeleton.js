// Joint math for the skinned bodies (PLAN.md section 12, WP7; data format in blender/README.md,
// "Skeleton, joint offsets and clips"). The core is pure (arrays only, testable in node); the
// last function writes the result into a three.js SkinnedMesh.
//
// Every joint has an identity rest rotation ("world-aligned frames"), so for morph weights w_k:
//   head_b      = bones[b].head + sum_k w_k * keyJointDeltas[k][b]
//   bone.position = head_b - head_parent(b)          (Hips: head_b)
//   boneInverse = translate(-head_b)                  (always from the REST heads)
// With all rotations identity, skinning is then the identity on the morphed rest mesh.

/** Index the skeleton of one bodies.json entry: names, parent indices, rest heads. */
export function prepareSkeleton(body) {
  const bones = body.skeleton?.bones ?? [];
  const index = new Map(bones.map((b, i) => [b.name, i]));
  return {
    names: bones.map((b) => b.name),
    parents: bones.map((b) => (b.parent == null ? -1 : index.get(b.parent) ?? -1)),
    heads: bones.map((b) => b.head.slice(0, 3)),
    deltas: body.skeleton?.keyJointDeltas ?? {},
    index,
  };
}

/**
 * Joint heads (metres, root scale 1) for morph influences { morphName: weight >= 0 } (the same
 * map the morph targets get, i.e. _min deltas with |w| for negative signed weights). Keys without
 * joint deltas contribute nothing.
 */
export function jointHeads(skel, influences) {
  const heads = skel.heads.map((h) => h.slice());
  for (const [name, w] of Object.entries(influences)) {
    const d = skel.deltas[name];
    if (!d || !w) continue;
    for (let b = 0; b < heads.length; b++) {
      const db = d[b];
      if (!db) continue;
      heads[b][0] += w * db[0];
      heads[b][1] += w * db[1];
      heads[b][2] += w * db[2];
    }
  }
  return heads;
}

/** Bone-local rest positions: head - parent head (roots keep their head). */
export function localPositions(skel, heads) {
  return heads.map((h, b) => {
    const p = skel.parents[b];
    return p < 0 ? h.slice() : [h[0] - heads[p][0], h[1] - heads[p][1], h[2] - heads[p][2]];
  });
}

/**
 * Write joint heads into a three.js SkinnedMesh: bone local positions and inverse bind matrices
 * (translate(-head)). Bones are matched by name. Rotations are left to the caller (animation);
 * the Hips position is also written (the animator overrides it while a clip plays).
 */
export function applyJoints(mesh, skel, heads) {
  const local = localPositions(skel, heads);
  const { bones, boneInverses } = mesh.skeleton;
  for (let i = 0; i < bones.length; i++) {
    const b = skel.index.get(bones[i].name);
    if (b === undefined) continue;
    bones[i].position.fromArray(local[b]);
    const h = heads[b];
    boneInverses[i].makeTranslation(-h[0], -h[1], -h[2]);
  }
}
