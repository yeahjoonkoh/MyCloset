// WebAssembly kernels for the cloth solver (Round 11): wasm/cloth.c compiled to wasm/cloth.wasm.
// homeCloth() moves a cloth's solver arrays into a fresh WebAssembly instance's memory and replaces
// them with typed-array views on it, so the JS code keeps working on the same arrays while
// solveDistances / bendForces (solver.js) run the WebAssembly versions on them. One instance per
// cloth: a later memory growth can never detach another cloth's arrays. Without WebAssembly (or
// in node tests) nothing changes.

import { registerWasm } from './solver.js';

const F64 = ['x', 'v', 'w', 'edgeRest', 'edgeComp', 'bendRest', 'bendComp', 'seamBendRest', 'isoK', 'isoC', 'isoSK', 'isoSC'];
const I32 = ['edges', 'bends', 'seamBends', 'isoI', 'isoSI'];

let module = null;

/** Compile the module once (bytes or a URL). Returns false if WebAssembly is unavailable. */
export async function loadClothWasm(src) {
  if (module) return true;
  try {
    const bytes = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
    module = await WebAssembly.compile(bytes);
    return true;
  } catch (err) {
    console.warn(`cloth WebAssembly unavailable (${err.message}); using JavaScript`);
    return false;
  }
}

export const wasmReady = () => Boolean(module);

/**
 * Re-home a cloth (buildCloth result) in WebAssembly memory. extra: { name: length } additional
 * Float64 arrays (e.g. the live simulation's scaled bending compliance). Returns the instance.
 */
export function homeCloth(c, extra = {}) {
  if (!module) return null;
  const W = new WebAssembly.Instance(module, {}).exports;
  const plan = [...F64.map((k) => [k, c[k], Float64Array]), ...I32.map((k) => [k, c[k], Int32Array]),
    ...Object.entries(extra).map(([k, n]) => [k, new Float64Array(n), Float64Array])].filter(([, a]) => a);
  const ptr = plan.map(([, a, C]) => W.alloc(Math.max(1, a.length) * C.BYTES_PER_ELEMENT)); // all allocations first: no growth after the views
  plan.forEach(([k, a, C], i) => {
    const view = new C(W.memory.buffer, ptr[i], a.length);
    view.set(a);
    c[k] = view;
    registerWasm(view, W, ptr[i]);
  });
  c.wasm = W;
  return W;
}
