import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeometryBridge, createGeometryPool } from './wwwroot/geometry-pool.js';

function fakeWorkers(t, fail = false, deferred = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers = [];
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    constructor(url) { this.url = url; workers.push(this); }

    postMessage(data) {
      if (data.slot) {
        this.slot = data.slot;
        this.onmessage({ data: { ready: true } });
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
test('a heavy packet runs on a heavy worker only and does not hold up the other packets', async t => {
  const workers = fakeWorkers(t, false, true);
  const pool = await createGeometryPool(4);
  t.after(() => pool.stop());
  assert.ok(pool.configure('{}', false));
  const heavy = value => {
    const bytes = new Uint8Array(1024 * 1024 + 1);
    bytes[0] = value;
    return bytes;
  };
  const tickets = [heavy(1), heavy(2), Uint8Array.of(3), Uint8Array.of(4), Uint8Array.of(5)].map(bytes => pool.submit(bytes));
  // One of the four workers is heavy. The second heavy packet waits for it; the other packets use the others.
  assert.deepEqual(workers.map(worker => worker.decoded), [[3], [4], [5], [1]]);
  assert.equal(pool.stats().maxWaiting, 1);
  workers[3].finish();
  assert.equal(pool.collect(tickets[0])[0], 1);
  assert.deepEqual(workers[3].decoded, [1, 2]);
  workers[3].finish();
  assert.equal(pool.collect(tickets[1])[0], 2);
  for (const worker of workers.slice(0, 3)) worker.finish();
  for (const [index, value] of [3, 4, 5].entries()) assert.equal(pool.collect(tickets[index + 2])[0], value);
  assert.equal(pool.stats().failures, 0);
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
