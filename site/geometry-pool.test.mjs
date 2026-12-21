import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeometryBridge, createGeometryPool } from './wwwroot/geometry-pool.js';

function fakeWorkers(t, fail = false, deferred = false, delayStartup = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers = [];
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    constructor(url) { this.url = url; workers.push(this); }

    postMessage(data) {
      if (data.slot) {
        this.slot = data.slot;
        if (data.deferred) {
          this.onmessage({ data: { prepared: true } });
          return;
        }
      }
      if (data.slot || data.initialize) {
        assert.equal(this.ready, undefined);
        this.ready = () => {
          Atomics.store(this.slot.state, 0, 0);
          if (!data.initialize) this.onmessage({ data: { ready: true } });
        };
        if (!delayStartup) this.ready();
      } else if ('schema' in data) {
        Atomics.store(this.slot.state, 0, 0);
      } else if ('nameIds' in data) {
        this.nameIds = data.nameIds;
        Atomics.store(this.slot.state, 0, 0);
      } else if (fail) {
        Atomics.store(this.slot.state, 0, -1);
      } else if (deferred) {
        // The packet stays with the worker until the test finishes it.
        (this.decoded ??= []).push(this.slot.input[0]);
        this.finish = () => {
          this.slot.output[0] = this.slot.input[0];
          Atomics.store(this.slot.state, 1, 16);
          Atomics.store(this.slot.state, 2, 1234);
          Atomics.store(this.slot.state, 0, 2);
        };
      } else {
        this.slot.output[0] = this.slot.input[0];
        Atomics.store(this.slot.state, 1, data.scanNames ? 4 : 16);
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

test('a reader restart before partitions terminates the workers without starting their runtimes', async t => {
  const workers = fakeWorkers(t);
  const bridge = createGeometryBridge({ withResourceLoader() {} }, 2, true);
  t.after(bridge.close);
  await bridge.start({ EnableSourceGeometryQueue() {} }, undefined, undefined, { deferUntilPartitions: true });
  assert.equal(bridge.imports.geometrySubmit(Uint8Array.of(1)), -1);
  bridge.close();
  bridge.warmup();
  assert.equal(workers.length, 2);
  assert.ok(workers.every(worker => worker.terminated && !worker.ready));
});

test('partition progress starts each worker once and configuration waits for readiness', async t => {
  const workers = fakeWorkers(t, false, false, true);
  const pool = await createGeometryPool(2, undefined, true, true);
  t.after(pool.stop);
  pool.warmup();
  pool.warmup();
  assert.equal(workers.length, 2);
  workers[0].ready();
  const waits = [];
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Atomics, 'wait', (state, index, expected, timeout) => {
    if (Atomics.load(state, index) !== expected) return 'not-equal';
    waits.push({ state, timeout });
    now += 9;
    workers[1].ready();
    return 'ok';
  });
  assert.ok(pool.configure('{}', false));
  assert.equal(waits.length, 1);
  assert.equal(pool.stats().startupWaitMs, 9);
  assert.equal(waits[0].state, workers[1].slot.state);
  assert.ok(waits[0].timeout > 0 && waits[0].timeout <= 30_000);
  assert.equal(pool.collect(pool.submit(Uint8Array.of(42)))[0], 42);
});

test('the first queue can start the decoders without a partition progress event', async t => {
  const workers = fakeWorkers(t);
  const pool = await createGeometryPool(1, undefined, true, true);
  t.after(pool.stop);
  assert.ok(pool.configureNames(Uint8Array.of(41), true));
  assert.equal(pool.stats().startupWaitMs, 0);
  assert.equal(workers.length, 1);
  assert.equal(pool.collect(pool.submit(Uint8Array.of(7), true), 4)[0], 7);
});

for (const failure of ['error', 'timeout']) {
  test('deferred startup falls back to local decoding on ' + failure, async t => {
    const workers = fakeWorkers(t, false, false, true);
    const pool = await createGeometryPool(2, undefined, true, true);
    t.after(pool.stop);
    pool.warmup();
    if (failure === 'error') workers[0].onerror();
    t.mock.method(Atomics, 'wait', () => 'timed-out');
    assert.equal(pool.configure('{}', false), false);
    assert.equal(pool.submit(Uint8Array.of(41)), -1);
    pool.warmup();
    assert.equal(workers.length, 2);
    assert.ok(workers.every(worker => worker.terminated));
    assert.equal(pool.stats().failures, 1);
  });
}

test('geometry replies remain readable after the worker slot is reused', async t => {
  const workers = fakeWorkers(t);
  const pool = await createGeometryPool(2);
  t.after(() => pool.stop());
  assert.ok(workers.every(worker => worker.url.pathname.endsWith('/geometry-decoder.js')));
  assert.ok(pool.configure('{}', false));
  const first = pool.submit(Uint8Array.of(41));
  const second = pool.submit(Uint8Array.of(42));
  assert.equal(first, 0);
  assert.equal(second, 1);
  const reply = pool.collect(first);
  const third = pool.submit(Uint8Array.of(43));
  assert.equal(third, 2);
  assert.equal(pool.collect(third)[0], 43);
  assert.equal(pool.collect(second)[0], 42);
  assert.equal(reply[0], 41);
  pool.stop();
  assert.equal(pool.stats().workerWasmBytes[0], 1234);
  assert.ok(workers.every(worker => worker.terminated));
});

test('packets that find no free slot wait in the pool and a finished slot is reused before the head reply is ready', async t => {
  const workers = fakeWorkers(t, false, true);
  const pool = await createGeometryPool(2);
  t.after(() => pool.stop());
  assert.ok(pool.configure('{}', false));
  const tickets = [41, 42, 43, 44, 45].map(value => pool.submit(Uint8Array.of(value)));
  assert.deepEqual(tickets, [0, 1, 2, 3, 4]);
  assert.equal(pool.stats().maxWaiting, 3);
  assert.deepEqual(workers.map(worker => worker.decoded), [[41], [42]]);

  // The second worker finishes first. Its reply is taken, and the next waiting packet starts on it while the first
  // packet, the head of the consumer's queue, is still being decoded.
  workers[1].finish();
  assert.equal(pool.collect(tickets[1])[0], 42);
  assert.deepEqual(workers.map(worker => worker.decoded), [[41], [42, 43]]);

  workers[0].finish();
  workers[1].finish();
  assert.equal(pool.collect(tickets[0])[0], 41);
  assert.equal(pool.collect(tickets[2])[0], 43);
  workers[0].finish();
  workers[1].finish();
  assert.equal(pool.collect(tickets[3])[0], 44);
  workers[0].finish();
  workers[1].finish();
  assert.equal(pool.collect(tickets[4])[0], 45);
  assert.equal(pool.stats().completed, 5);
  assert.equal(pool.stats().failures, 0);
});
test('polling a slow ticket keeps the other slots running and preserves their replies', async t => {
  const workers = fakeWorkers(t, false, true);
  const bridge = createGeometryBridge({ withResourceLoader() {} }, 2, true);
  t.after(bridge.close);
  await bridge.start({ EnableSourceGeometryQueue() {} });
  const api = bridge.imports;
  assert.ok(api.geometryConfigure('{}', false));
  const [first, second, third] = [7, 8, 9].map(value => api.geometrySubmit(Uint8Array.of(value)));
  workers[1].finish();
  assert.equal(api.geometryPending(first), true);
  assert.deepEqual(workers[1].decoded, [8, 9]);
  assert.equal(api.geometryPending(second), false);
  workers[1].finish();
  workers[0].finish();
  assert.equal(api.geometryPending(first), false);
  assert.equal(api.geometryPending(first), false);
  assert.deepEqual([first, second, third].map(ticket => api.geometryCollect(ticket)[0]), [7, 8, 9]);
  bridge.close();
  assert.equal(api.geometryPending(first), false);
});

test('a failed geometry worker returns an empty reply for local decoding', async t => {
  const workers = fakeWorkers(t, true);
  const pool = await createGeometryPool(2);
  t.after(() => pool.stop());
  assert.ok(pool.configure('{}', false));
  const ticket = pool.submit(Uint8Array.of(41));
  assert.equal(pool.pending(ticket), false);
  assert.equal(pool.collect(ticket).length, 0);
  assert.equal(pool.submit(Uint8Array.of(42)), -1);
  assert.equal(pool.stats().failures, 1);
  assert.ok(workers.every(worker => worker.terminated));
});

test('geometry submission copies a managed view into the shared slot before publishing the packet', async t => {
  const workers = fakeWorkers(t);
  const pool = await createGeometryPool(1);
  t.after(pool.stop);
  const bytes = Uint8Array.of(255, 21, 22, 255);
  const view = {
    length: 2,
    copyTo(destination) {
      assert.ok(destination.buffer instanceof SharedArrayBuffer);
      assert.equal(Atomics.load(workers[0].slot.state, 0), 0);
      destination.set(bytes.subarray(1, 3));
    },
  };
  const ticket = pool.submit(view);
  bytes.fill(0);
  assert.equal(ticket, 0);
  assert.equal(Atomics.load(workers[0].slot.state, 1), 16);
  assert.deepEqual(workers[0].slot.input.subarray(0, 3), Uint8Array.of(21, 22, 0));
  assert.equal(pool.collect(ticket)[0], 21);
  assert.equal(pool.stats().directInputBytes, 2);
});

test('the geometry bridge copies the exact reply into a reusable destination before releasing the slot', async t => {
  const workers = fakeWorkers(t);
  const bridge = createGeometryBridge({ withResourceLoader() {} }, 1);
  t.after(bridge.close);
  await bridge.start({ EnableSourceGeometryQueue() {} });
  const imports = bridge.imports;
  const buffer = new Uint8Array(24).fill(255);
  let expected = 0;
  for (const value of [41, 42]) {
    const ticket = imports.geometrySubmit(Uint8Array.of(value));
    assert.equal(ticket, expected++);
    const length = imports.geometryReplyLength(ticket);
    assert.equal(length, 16);
    // The reply is taken out of the slot as soon as it is complete.
    assert.equal(Atomics.load(workers[0].slot.state, 0), 0);
    assert.ok(imports.geometryCopyReply(ticket, buffer.subarray(4, 4 + length)));
    assert.equal(Atomics.load(workers[0].slot.state, 0), 0);
    assert.equal(buffer[4], value);
    assert.deepEqual(buffer.subarray(5, 20), new Uint8Array(15));
    assert.deepEqual(buffer.subarray(0, 4), Uint8Array.of(255, 255, 255, 255));
    assert.deepEqual(buffer.subarray(20), Uint8Array.of(255, 255, 255, 255));
  }
});

test('a mismatched geometry destination leaves its bytes intact and stops the pool', async t => {
  const workers = fakeWorkers(t);
  const pool = await createGeometryPool(1);
  t.after(pool.stop);
  const ticket = pool.submit(Uint8Array.of(41));
  const length = pool.replyLength(ticket);
  const destination = new Uint8Array(length - 1);
  assert.equal(pool.copyReply(ticket, destination), false);
  assert.deepEqual(destination, new Uint8Array(15));
  assert.equal(pool.stats().completed, 0);
  assert.equal(pool.stats().failures, 1);
  assert.ok(workers[0].terminated);
});

test('the geometry bridge starts workers with the viewer loader and stops them after the read', async t => {
  const workers = fakeWorkers(t);
  const builder = { withResourceLoader(callback) { assert.equal(typeof callback, 'function'); } };
  const bridge = createGeometryBridge(builder, 2, true);
  t.after(bridge.close);
  let configured;
  await bridge.start({ EnableSourceGeometryQueue(capacity) { configured = capacity; } });
  assert.equal(configured, 2);
  assert.ok(workers.every(worker => worker.url.pathname.endsWith('/geometry-reader-decoder.js')));
  assert.ok(bridge.imports.geometryConfigure('{}', false));
  bridge.imports.geometryStop();
  assert.ok(workers.every(worker => worker.terminated));
  assert.equal(bridge.imports.geometrySubmit(Uint8Array.of(1)), -1);
});

test('the viewer reuses the geometry workers and accepts a four-byte name reply', async t => {
  const workers = fakeWorkers(t);
  const bridge = createGeometryBridge({ withResourceLoader() {} }, 2);
  t.after(bridge.close);
  const heap = Uint8Array.of(0, 41, 42);
  await bridge.start({ EnableSourceGeometryQueue() {}, EnableSourceNameQueue() {} }, () => heap.length, () => heap);

  assert.ok(bridge.imports.geometryConfigure('{}', false));
  bridge.imports.geometryStop();
  assert.ok(workers.every(worker => !worker.terminated));
  const ids = Uint8Array.of(1, 0, 0, 0);
  assert.ok(bridge.imports.nameConfigure(ids, true));
  assert.ok(workers.every(worker => worker.nameIds === ids));
  const ticket = bridge.imports.nameSubmit(1, 2);
  assert.deepEqual(bridge.imports.nameCollect(ticket), Uint8Array.of(41, 0, 0, 0));
  bridge.imports.nameStop();
  assert.ok(workers.every(worker => worker.terminated));
});
