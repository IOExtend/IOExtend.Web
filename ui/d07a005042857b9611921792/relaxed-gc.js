// Even a small element table can describe geometry that fills the wasm32 heap.
// Start collecting before that happens and keep the strict retry for larger working sets.
export const relaxedGcParams = 'soft-heap-limit=2048m,nursery-size=64m';
export const relaxedGcElementLimit = 250_000;
