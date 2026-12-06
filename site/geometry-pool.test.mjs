import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeometryPool } from './wwwroot/geometry-pool.js';

function fakeWorkers(t, fail = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers = [];
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    constructor() { workers.push(this); }

    postMessage(data) {
      if (data.slot) {
        this.slot = data.slot;
        this.onmessage({ data: { ready: true } });
      } else if ('schema' in data) {
        Atomics.store(this.slot.state, 0, 0);
      } else if (fail) {
        Atomics.store(this.slot.state, 0, -1);
      } else {
        this.slot.output[0] = this.slot.input[0];
        Atomics.store(this.slot.state, 1, 16);
        Atomics.store(this.slot.state, 2, 1234);
        Atomics.store(this.slot.state, 0, 2);
      }
    }

    terminate() { this.terminated = true; }
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else delete globalThis.Worker;
  });
  return workers;
}

test('geometry replies remain readable after the worker slot is reused', async t => {
  const workers = fakeWorkers(t);
  const pool = await createGeometryPool(2);
  t.after(() => pool.stop());
  assert.ok(pool.configure('{}', false));
  const first = pool.submit(Uint8Array.of(41));
  const second = pool.submit(Uint8Array.of(42));
  assert.equal(first, 0);
  assert.equal(second, 1);
  const reply = pool.collect(first);
  assert.equal(pool.submit(Uint8Array.of(43)), first);
  assert.equal(pool.collect(first)[0], 43);
  assert.equal(pool.collect(second)[0], 42);
  assert.equal(reply[0], 41);
  pool.stop();
  assert.deepEqual(pool.stats().workerWasmBytes, [1234, 1234]);
  assert.ok(workers.every(worker => worker.terminated));
});

test('a failed geometry worker returns an empty reply for local decoding', async t => {
  const workers = fakeWorkers(t, true);
  const pool = await createGeometryPool(2);
  t.after(() => pool.stop());
  assert.ok(pool.configure('{}', false));
  assert.equal(pool.collect(pool.submit(Uint8Array.of(41))).length, 0);
  assert.equal(pool.submit(Uint8Array.of(42)), -1);
  assert.equal(pool.stats().failures, 1);
  assert.ok(workers.every(worker => worker.terminated));
});
