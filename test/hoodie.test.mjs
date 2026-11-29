// Hooded full-zip jacket (Round 11): node test/hoodie.test.mjs  (exit code 1 on failure)
// 1. Pattern: every size drafts six pieces; each hood neck edge equals its neckline half and the
//    crown seam halves are equal (to 0.01 cm); the meshes have no missing boundary segments.
// 2. Drape on the default female body in M: settles with the seams closed, nothing inside the skin,
//    the hood down (its top less than 12 cm above the HPS, i.e. lying on the neck / upper back, not
//    standing up around an absent head), the fleece of the long sleeves not over-stretched (< 15 %;
//    the elastic rib cuffs may stretch), the chest
//    and the length within 3 % of the chart.
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { draftPattern, pieceIds } = await mod('pattern.js');
const { buildGarmentPattern } = await mod('patternMesh.js');
const garment = JSON.parse(readFileSync(`${root}/public/garments/si-hooded-full-zip.json`));

let fails = 0;
const check = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`); };

check(pieceIds(garment).join() === 'front,back,sleeveL,sleeveR,hoodL,hoodR', `pieces: ${pieceIds(garment).join(', ')}`);
for (const s of garment.sizes) {
  const d = draftPattern(garment, s.id);
  const hood = d.seams.filter((x) => /hood|crown/.test(x.type));
  const worst = Math.max(...hood.map((x) => Math.abs(x.diff)));
  check(hood.length === 5 && worst < 0.01, `${s.id}: 5 hood seams, largest length difference ${worst.toFixed(4)} cm`);
  const G = buildGarmentPattern(garment, s.id, { h: 2 });
  const missing = Object.values(G.mesh.pieces).reduce((a, p) => a + p.stats.missingBoundary, 0);
  check(missing === 0, `${s.id}: mesh ${G.mesh.vertexCount} vertices, ${missing} missing boundary segments`);
}

const { bodyLoader } = await import(pathToFileURL(`${root}/test/lib/body.mjs`).href);
const { prepareShape, prepareBodyFit } = await mod('garmentMesh.js');
const { clothBodyInput } = await mod('cloth/bodyInput.js');
const { DrapeJob } = await mod('cloth/job.js');
const L = await bodyLoader(root);
const b = await L.body('female', 163, 68);
const S = prepareShape(b), F = prepareBodyFit(S, b);
const input = clothBodyInput(S, F, { ...b, garment, size: 'M' });
const J = new DrapeJob({ garment, size: 'M', h: 2, body: { ...input, key: 'hoodie-female' } });
while (!J.done) J.advance(20);
const r = J.finish(), st = r.stats;
check(st.maxSeamGapCm < 0.1, `drape: seams closed (max gap ${st.maxSeamGapCm.toFixed(3)} cm)`);
check(st.insideCount === 0, `drape: ${st.insideCount} particles inside the skin (deepest ${st.maxPenetrationCm.toFixed(2)} cm)`);
const m = J.D.G.mesh, x = J.D.cloth.x;
let top = -Infinity;
for (const id of ['hoodL', 'hoodR']) { const o = m.offsets[id], n = m.pieces[id].vertices.length / 2; for (let k = 0; k < n; k++) top = Math.max(top, x[3 * (o + k) + 1]); }
check(top - input.B.H < 12, `drape: hood down, top ${(top - input.B.H).toFixed(1)} cm above the HPS (< 12)`);
// fleece sleeve outside the elastic rib cuff (the rib stretches by design)
const Fd = J.mesh.fields, cuffW = garment.fabric.rib.width.cuff;
let sleeveMax = 0, cuffMax = 0;
for (let g = 0; g < m.vertexCount; g++) if (m.vertexKind[g] === 1) { if (Fd[4 * g + 1] > cuffW + 1) sleeveMax = Math.max(sleeveMax, r.strain[g]); else cuffMax = Math.max(cuffMax, r.strain[g]); }
check(sleeveMax < 0.15, `drape: fleece sleeve max stretch ${(100 * sleeveMax).toFixed(1)} % (< 15 %; rib cuff ${(100 * cuffMax).toFixed(1)} %)`);
for (const k of ['chest', 'length']) check(Math.abs(st.measures.err[k]) < 0.03, `drape: ${k} ${st.measures.cm[k].toFixed(1)} cm vs chart ${st.measures.chart[k]} (${(100 * st.measures.err[k]).toFixed(1)} %)`);

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
