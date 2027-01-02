import assert from 'node:assert/strict';
import { Worker as Thread } from 'node:worker_threads';
import test from 'node:test';
import { bufferScratchFile, cacheSceneScratch } from './wwwroot/reader-scratch.js';
import { writeBehind } from './wwwroot/scratch-writer.js';

const KiB = 1024;
const source = new URL('./wwwroot/scratch-writer-worker.js', import.meta.url).href;

// A file in shared memory. The worker runs in a real thread with a handle of its own, like in the browser.
const files = `(shared, { fails, opens, delay } = {}) => {
  const bytes = new Uint8Array(shared.bytes), state = new Int32Array(shared.state);
  return { async createSyncAccessHandle() {
    if (opens === false) throw new Error('locked');
    Atomics.add(state, 1, 1);
    return {
      read(target, { at }) {
        const count = Math.max(0, Math.min(target.byteLength, Atomics.load(state, 0) - at));
        target.set(bytes.subarray(at, at + count));
        return count;
      },
      write(from, { at }) {
        if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        if (fails) throw Object.assign(new Error('full'), { name: fails });
        const count = Math.min(from.byteLength, 100 * 1024);
        bytes.set(from.subarray(0, count), at);
        Atomics.store(state, 0, Math.max(Atomics.load(state, 0), at + count));
        return count;
      },
      truncate(size) { bytes.fill(0, size); Atomics.store(state, 0, size); },
      flush() {},
      close() { Atomics.sub(state, 1, 1); },
    };
  } };
}`;

async function open(options, slots = 4) {
  const shared = { bytes: new SharedArrayBuffer(8 * KiB * KiB), state: new SharedArrayBuffer(8) };
  globalThis.Worker = class {
    constructor() {
      this.thread = new Thread(`const { parentPort } = require('node:worker_threads');
        globalThis.self = { postMessage: data => parentPort.postMessage(data) };
        parentPort.once('message', async ({ shared, options, data }) => {
          await import(${JSON.stringify(source)});
          self.onmessage({ data: { ...data, fileHandle: (${files})(shared, options) } });
        });`, { eval: true });
      this.thread.on('message', data => this.onmessage({ data }));
    }
    postMessage({ fileHandle, ...data }) { this.thread.postMessage({ shared, options, data }); }
    terminate() { this.thread.terminate(); }
  };
  const fileHandle = eval(files)(shared);
  if (options?.modes === false) {
    const plain = fileHandle.createSyncAccessHandle;
    fileHandle.createSyncAccessHandle = async mode => { if (mode) throw new TypeError('mode'); return plain(); };
  }
  if (options?.maxRead) {
    // A handle may return less than asked for in one read.
    const plain = fileHandle.createSyncAccessHandle;
    fileHandle.createSyncAccessHandle = async mode => {
      const handle = await plain(mode);
      const read = handle.read.bind(handle);
      handle.read = (target, position) => read(target.subarray(0, Math.min(target.byteLength, options.maxRead)), position);
      return handle;
    };
  }
  const state = new Int32Array(shared.state);
  return { file: await writeBehind(fileHandle, slots), bytes: new Uint8Array(shared.bytes), handles: () => Atomics.load(state, 1) };
}

test('reads see every earlier write, written or still waiting', async () => {
  const { file, bytes, handles } = await open({ delay: 1 });
  const expected = new Uint8Array(4 * KiB * KiB);
  let seed = 1;
  const next = limit => (seed = seed * 48271 % 2147483647) % limit;
  let length = 0;
  for (let step = 0; step < 240; step++) {
    const count = 1 + next(step % 50 ? 9 * KiB : 700 * KiB);
    const at = step % 3 ? Math.min(length, expected.length - count) : next(Math.min(length + 1, expected.length - count));
    if (step % 5 === 4) {
      const read = new Uint8Array(count);
      const got = file.read(read, { at });
      assert.equal(got, Math.max(0, Math.min(count, length - at)));
      assert.deepEqual(read.subarray(0, got), expected.subarray(at, at + got));
    } else {
      const part = new Uint8Array(count).fill(1 + step % 250);
      assert.equal(file.write(part, { at }), count);
      part.fill(0);
      expected.fill(1 + step % 250, at, at + count);
      length = Math.max(length, at + count);
    }
    if (step === 110) {
      file.truncate(0);
      expected.fill(0);
      length = 0;
    }
  }
  file.close();
  assert.deepEqual(bytes.subarray(0, expected.length), expected);
  assert.equal(handles(), 0);
});

test('the buffers of the reader work over it', async () => {
  const { file, bytes } = await open();
  const budget = { available: 1024 * KiB };
  const scratch = bufferScratchFile(cacheSceneScratch(file, 2), budget);
  for (let index = 0; index < 40; index++) scratch.write(new Uint8Array(100 * KiB).fill(index + 1), { at: index * 100 * KiB });
  const read = new Uint8Array(3);
  for (const index of [39, 0, 20]) {
    scratch.read(read, { at: index * 100 * KiB + 50 });
    assert.deepEqual([...read], [index + 1, index + 1, index + 1]);
  }
  scratch.close();
  for (let index = 0; index < 40; index++) assert.equal(bytes[index * 100 * KiB], index + 1);
});

test('an error of the worker comes with a later call, and closing still lets go of the file', async () => {
  for (const [fails, expected] of [['QuotaExceededError', /quota/], ['UnknownError', /scratchFailed/]]) {
    const { file, handles } = await open({ fails });
    assert.throws(() => { for (;;) file.write(new Uint8Array(300 * KiB), { at: 0 }); }, expected);
    assert.throws(() => file.close(), expected);
    file.close();
    assert.equal(handles(), 0);
  }
});

test('a read before a waiting write further on gives zeros, as in a file', async () => {
  const { file } = await open({ delay: 200 });
  file.write(new Uint8Array(300 * KiB).fill(7), { at: 1024 * KiB });
  const read = new Uint8Array(100).fill(1);
  assert.equal(file.read(read, { at: 50 }), 100);
  assert.deepEqual(read, new Uint8Array(100));
  assert.equal(file.read(read, { at: 1024 * KiB - 50 }), 100);
  assert.deepEqual([read[49], read[50]], [0, 7]);
  file.close();
});

test('a read through a handle that gives less per read gives all of the range', async () => {
  const { file } = await open({ maxRead: 64 * KiB });
  const data = new Uint8Array(1024 * KiB);
  for (let index = 0; index < data.length; index++) data[index] = index % 251 + 1;
  assert.equal(file.write(data, { at: 0 }), data.length);
  file.flush();
  const read = new Uint8Array(data.length);
  assert.equal(file.read(read, { at: 0 }), data.length);
  assert.deepEqual(read, data);
  file.close();
});

test('without a second handle or the memory the file is used directly', async () => {
  for (const [options, slots] of [[{ opens: false }], [{ modes: false }], [{}, 2 ** 40]]) {
    const { file, bytes, handles } = await open(options, slots);
    assert.equal(file.write(new Uint8Array(3).fill(5), { at: 0 }), 3);
    assert.equal(bytes[2], 5);
    assert.equal(handles(), 1);
    file.close();
    assert.equal(handles(), 0);
  }
});
