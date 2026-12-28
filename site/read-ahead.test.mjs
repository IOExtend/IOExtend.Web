import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createInputReader } from './wwwroot/input-reader.js';
import { createReadAhead } from './wwwroot/read-ahead.js';

const MiB = 1024 * 1024;
const source = await readFile(new URL('./wwwroot/read-ahead-worker.js', import.meta.url), 'utf8');
const value = position => position % 251;
const fill = (start, end) => Uint8Array.from({ length: end - start }, (_, i) => value(start + i));

// The worker file runs here in the thread of its owner, so every window is ready at once.
function pool(size, { fails = () => false, starts = true } = {}) {
  const read = [];
  const live = new Set();
  class Reader {
    readAsArrayBuffer({ start, end }) {
      if (fails(start)) throw new Error('unreadable');
      read.push([start, end]);
      return fill(start, end).buffer;
    }
  }
  globalThis.Worker = class {
    constructor() {
      live.add(this);
      this.self = { postMessage: data => this.onmessage({ data }) };
      new Function('self', 'FileReaderSync', source)(this.self, Reader);
    }
    postMessage(data) {
      if (starts) this.self.onmessage({ data });
      else this.onerror();
    }
    terminate() { live.delete(this); }
  };
  const file = { size, slice: (start, end) => ({ start, end }) };
  const ahead = createReadAhead(file, 1);
  const direct = [];
  const input = createInputReader(file, {
    readAsArrayBuffer({ start, end }) { direct.push([start, end]); return fill(start, end).buffer; },
  }, true, undefined, 32 * MiB, ahead);
  function check(position, count) {
    const bytes = new Uint8Array(count);
    assert.equal(input(position, bytes, 0, count), true);
    assert.deepEqual(bytes, fill(position, position + count));
  }
  return { ahead, check, direct, read, live };
}

test('a sequential read takes every window after the first from the workers, up to the end of the file', async () => {
  const size = 18 * MiB + 5;
  const { ahead, check, direct, read } = pool(size);
  assert.equal(await ahead.ready, true);
  for (let at = 0; at < size; at += MiB) check(at, Math.min(MiB, size - at));
  assert.deepEqual(direct, [[0, 4 * MiB]]);
  assert.deepEqual(read, [4, 8, 12, 16].map(at => [at * MiB, Math.min((at + 4) * MiB, size)]));
});

test('a jump reads the file directly and the windows that were fetched stay usable', async () => {
  const { check, direct } = pool(40 * MiB);
  check(0, 1);
  check(30 * MiB + 3, 10);
  check(5 * MiB - 1, 2);
  check(7 * MiB, 2 * MiB);
  assert.deepEqual(direct, [[0, 4 * MiB], [30 * MiB, 30.5 * MiB]]);
});

test('a window that a worker cannot read is read directly and stops the workers', async () => {
  const { check, direct, live } = pool(20 * MiB, { fails: start => start === 8 * MiB });
  for (let at = 0; at < 20; at++) check(at * MiB, MiB);
  assert.deepEqual(direct.slice(0, 2), [[0, 4 * MiB], [8 * MiB, 12 * MiB]]);
  assert.equal(live.size, 0);
});

test('workers that do not start leave the reading to the caller', async () => {
  const { ahead, check, direct, live } = pool(20 * MiB, { starts: false });
  assert.equal(await ahead.ready, false);
  assert.equal(live.size, 0);
  for (let at = 0; at < 20; at++) check(at * MiB, MiB);
  assert.equal(direct.length, 5);
});
