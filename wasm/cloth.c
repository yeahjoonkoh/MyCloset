// Hot cloth-solver kernels for WebAssembly (prototype, Round 11). Same maths and order as the JS
// versions in src/cloth/solver.js (results are bit-identical up to floating-point contraction).
// Build: wasm/build.sh  (clang --target=wasm32 -O3 -msimd128, strict IEEE (no fast-math), no libc)
#include <wasm_simd128.h>
#define EXPORT __attribute__((visibility("default")))

static inline double fsqrt(double x) { return __builtin_sqrt(x); }

// XPBD distance constraints, one Gauss-Seidel pass, lambda = 0 (solveDistances)
EXPORT void solve_distances(double *x, const double *w, const int *idx, const double *rest, int count,
                            double comp, const double *compArr, double dt2) {
  for (int k = 0; k < count; k++) {
    int a = idx[2 * k], b = idx[2 * k + 1];
    double wa = w[a], wb = w[b], ws = wa + wb;
    if (ws == 0) continue;
    double *xa = x + 3 * a, *xb = x + 3 * b;
    double dx = xa[0] - xb[0], dy = xa[1] - xb[1], dz = xa[2] - xb[2];
    double L = fsqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-9) continue;
    double alpha = (compArr ? compArr[k] : comp) / dt2;
    double dl = -(L - rest[k]) / (ws + alpha) / L;
    xa[0] += wa * dl * dx; xa[1] += wa * dl * dy; xa[2] += wa * dl * dz;
    xb[0] -= wb * dl * dx; xb[1] -= wb * dl * dy; xb[2] -= wb * dl * dz;
  }
}

// isometric bending forces (bendForces): v += dt * w * (-C K (sum K x)); SIMD over the (x, y) pair
EXPORT void bend_forces(const double *x, double *v, const double *w, const int *I, const double *K, const double *C,
                        int count, double dt) {
  for (int h = 0; h < count; h++) {
    const int *ii = I + 4 * h; const double *kk = K + 4 * h;
    v128_t sxy = wasm_f64x2_splat(0); double sz = 0;
    for (int j = 0; j < 4; j++) {
      const double *p = x + 3 * ii[j];
      sxy = wasm_f64x2_add(sxy, wasm_f64x2_mul(wasm_f64x2_splat(kk[j]), wasm_v128_load(p)));
      sz += kk[j] * p[2];
    }
    double f = -C[h] * dt;
    for (int j = 0; j < 4; j++) {
      int i = ii[j]; double s = f * kk[j] * w[i]; double *q = v + 3 * i;
      wasm_v128_store(q, wasm_f64x2_add(wasm_v128_load(q), wasm_f64x2_mul(wasm_f64x2_splat(s), sxy)));
      q[2] += s * sz;
    }
  }
}

// bump allocator for the shared arrays (JS creates typed-array views on memory.buffer)
extern unsigned char __heap_base;
static unsigned long heap = 0;
EXPORT void *alloc(unsigned long bytes) {
  if (!heap) heap = (unsigned long)&__heap_base;
  heap = (heap + 15) & ~15ul;
  unsigned long p = heap; heap += bytes;
  unsigned long need = (heap + 65535) / 65536, have = __builtin_wasm_memory_size(0);
  if (need > have) __builtin_wasm_memory_grow(0, need - have);
  return (void *)p;
}
