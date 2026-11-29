#!/bin/sh
# Builds wasm/cloth.wasm from wasm/cloth.c (clang >= 16 with the wasm32 target + wasm-ld).
set -e
cd "$(dirname "$0")/.."
mkdir -p wasm
clang --target=wasm32 -O3 -msimd128 -fno-builtin -nostdlib \
  -Wl,--no-entry -Wl,--export-dynamic -Wl,--growable-table -Wl,--allow-undefined \
  -o wasm/cloth.wasm wasm/cloth.c
ls -l wasm/cloth.wasm
