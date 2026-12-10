// A model with few elements needs little memory, so the collector can leave its garbage for later and the read is
// faster. The element table tells which model that is as soon as it is read. A larger model, or one that still
// runs out of memory, is read again with the strict parameters of its runtime.
export const relaxedGcParams = 'nursery-size=64m';
export const relaxedGcElementLimit = 250_000;
