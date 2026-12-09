// Export a garment's sewing pattern from node (WP19 / WP24), same code as the page's "Export SVG".
//   node tools/pattern_export.mjs <size> <out.svg> [--garment=<id or path>] [--mesh[=h]] [--compare] [--no-allowance] [--u=<cm per px>] [--json=<garment.json>]
// --garment: a file in public/garments/ by id (e.g. pants-straight) or a path to a garment JSON (default tshirt).
// --u: annotation scale (default 0.075 = export; e.g. 0.18 reproduces the on-screen sheet).
// --json writes the step-2 garment structure (pieces, vertices, triangles, seams as index pairs).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const mod = (p) => import(pathToFileURL(`${root}/src/${p}`).href);
const { draftAll } = await mod('pattern.js');
const { buildGarmentPattern } = await mod('patternMesh.js');
const { patternSvg } = await mod('patternSvg.js');

const [size = 'M', out = `pattern-${size}.svg`, ...flags] = process.argv.slice(2);
const flag = (k) => flags.find((x) => x === `--${k}` || x.startsWith(`--${k}=`));
const val = (k, d) => { const x = flag(k); return x?.includes('=') ? x.split('=')[1] : d; };
const gArg = val('garment', 'tshirt');
const data = JSON.parse(readFileSync(gArg.includes('/') || gArg.endsWith('.json') ? gArg : `${root}/public/garments/${gArg}.json`));
const h = Number(val('mesh', data.pattern.mesh.target)) || data.pattern.mesh.target;
const g = flag('mesh') || flag('json') ? buildGarmentPattern(data, size, { h }) : null;
const { svg } = patternSvg(draftAll(data), size, {
  u: Number(val('u', 0.075)), export: true, mesh: flag('mesh') ? g.mesh : null, compare: Boolean(flag('compare')),
  allowance: !flag('no-allowance'), title: data.name,
});
writeFileSync(out, svg);
console.log(`wrote ${out} (${(svg.length / 1024).toFixed(0)} kB)`);
if (flag('json')) {
  const plain = JSON.stringify(g, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v, (x) => Math.round(x * 1e4) / 1e4) : v));
  writeFileSync(val('json'), plain);
  console.log(`wrote ${val('json')} (${(plain.length / 1024).toFixed(0)} kB)`);
}
