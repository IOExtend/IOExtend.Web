import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecordPool } from './parallel/records/downgrade-record-pool.js';

test('record workers receive the shared native WASM and their own batch buffers', async t => {
  const worker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  t.after(() => {
    if (worker) Object.defineProperty(globalThis, 'Worker', worker);
    else delete globalThis.Worker;
  });
  const messages = [];
  const terminated = [];
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    value: class {
      postMessage(message) {
        messages.push(message);
        queueMicrotask(() => this.onmessage({ data: { ready: true } }));
      }
      terminate() { terminated.push(this); }
    },
  });

  const binary = new Blob([Uint8Array.of(0, 97, 115, 109)]);
  const pool = await createRecordPool(2, binary);
  t.after(() => pool.stop());
  assert.equal(messages.length, 2);
  assert(messages.every(message => message.binary === binary));
  assert.notEqual(messages[0].slot.input.buffer, messages[1].slot.input.buffer);

  const fallback = await createRecordPool(1);
  fallback.stop();
  assert.equal(messages[2].binary, undefined);
  assert.equal(terminated.length, 1);
});
