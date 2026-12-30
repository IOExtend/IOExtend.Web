import assert from 'node:assert/strict';
import test from 'node:test';
import { bufferScratchFile, memoryScratchFile } from './wwwroot/reader-scratch.js';

function backingFile() {
  const bytes = new Uint8Array(32);
  let size = 0;
  return {
    bytes,
    writes: 0,
    closed: false,
    read(destination, { at }) {
      const source = bytes.subarray(at, Math.min(size, at + destination.length));
      destination.set(source);
      return source.length;
    },
    write(source, { at }) {
      assert.equal(source.buffer.resizable, false);
      this.writes++;
      const count = Math.min(2, source.length);
      bytes.set(source.subarray(0, count), at);
      size = Math.max(size, at + count);
      return count;
    },
    truncate(length) {
      bytes.fill(0, length);
      size = length;
    },
    close() { this.closed = true; },
  };
}

test('buffers random writes and commits the exact contents across partial backing writes', () => {
  const budget = { available: 8 };
  const file = backingFile();
  const scratch = bufferScratchFile(file, budget);
  assert.equal(scratch.write(Uint8Array.of(3, 4), { at: 2 }), 2);
  assert.equal(scratch.write(Uint8Array.of(9), { at: 3 }), 1);
  const output = new Uint8Array(5);
  assert.equal(scratch.read(output, { at: 0 }), 4);
  assert.deepEqual([...output], [0, 0, 3, 9, 0]);
  assert.equal(scratch.read(output, { at: 6 }), 0);
  assert.equal(file.writes, 0);

  scratch.commit();
  assert.equal(file.writes, 2);
  assert.equal(budget.available, 8);
  assert.equal(file.read(output, { at: 0 }), 4);
  assert.deepEqual([...output], [0, 0, 3, 9, 0]);
});

test('gives the bytes in memory away unwritten, across blocks and after an early part is overwritten', () => {
  const file = backingFile();
  const scratch = memoryScratchFile(file, 16, 4);
  assert.equal(scratch.write(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9), { at: 1 }), 9);
  scratch.write(Uint8Array.of(20, 30), { at: 3 });
  const output = new Uint8Array(12);
  assert.equal(scratch.read(output, { at: 2 }), 8);
  assert.deepEqual([...output.subarray(0, 8)], [2, 20, 30, 5, 6, 7, 8, 9]);
  assert.equal(scratch.read(output, { at: 10 }), 0);
  const { blocks, blockBytes, size } = scratch.take();
  assert.equal(blockBytes, 4);
  assert.deepEqual(blocks.flatMap(block => [...new Uint8Array(block)]).slice(0, size), [0, 1, 2, 20, 30, 5, 6, 7, 8, 9]);
  assert.equal(file.writes, 0);
  scratch.close();
  assert.equal(file.closed, true);
});

test('writes the bytes to the file past the limit or without memory for another block, and then gives nothing away', t => {
  for (const reason of ['limit', 'memory']) {
    const file = backingFile();
    const scratch = memoryScratchFile(file, reason === 'limit' ? 8 : 100, 4);
    scratch.write(Uint8Array.of(1, 2, 3, 4, 5, 6), { at: 0 });
    if (reason === 'memory') t.mock.method(globalThis, 'ArrayBuffer', class { constructor() { throw new RangeError('no memory'); } });
    // The backing file of this test takes two bytes at a time, and the caller writes the rest.
    assert.equal(scratch.write(Uint8Array.of(7, 8, 9), { at: 6 }), 2);
    t.mock.restoreAll();
    assert.equal(scratch.write(Uint8Array.of(9), { at: 8 }), 1);
    assert.equal(scratch.take(), undefined);
    const output = new Uint8Array(9);
    assert.equal(scratch.read(output, { at: 0 }), 9);
    assert.deepEqual([...output], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  }
});

test('a spill reaches the file through a buffer that was empty until then', t => {
  const file = backingFile();
  const scratch = memoryScratchFile(bufferScratchFile(file, { available: 32 }), 100, 4);
  scratch.write(Uint8Array.of(1, 2, 3, 4), { at: 0 });
  t.mock.method(globalThis, 'ArrayBuffer', class { constructor() { throw new RangeError('no memory'); } });
  scratch.write(Uint8Array.of(5, 6), { at: 4 });
  t.mock.restoreAll();
  assert.equal(scratch.take(), undefined);
  scratch.close();
  const output = new Uint8Array(6);
  assert.equal(file.read(output, { at: 0 }), 6);
  assert.deepEqual([...output], [1, 2, 3, 4, 5, 6]);
});

test('spills to the backing file when the two streams use their shared budget', () => {
  const budget = { available: 4 * 1024 * 1024 + 3 };
  const partitions = backingFile();
  const triangles = backingFile();
  const first = bufferScratchFile(partitions, budget);
  const second = bufferScratchFile(triangles, budget);
  first.write(Uint8Array.of(1), { at: 0 });
  second.write(Uint8Array.of(2), { at: 2 });
  assert.equal(budget.available, 0);
  assert.equal(second.write(Uint8Array.of(3, 4), { at: 3 }), 2);
  assert.equal(budget.available, 3);
  assert.equal(partitions.writes, 0);
  const output = new Uint8Array(5);
  assert.equal(second.read(output, { at: 0 }), 5);
  assert.deepEqual([...output], [0, 0, 2, 3, 4]);
});

test('grows a large buffer in few steps and keeps what was written', t => {
  const megabyte = 1024 * 1024;
  const budget = { available: 512 * megabyte };
  const scratch = bufferScratchFile(backingFile(), budget);
  const resize = t.mock.method(ArrayBuffer.prototype, 'resize');
  for (let at = 0; at < 256; at++) scratch.write(Uint8Array.of(at), { at: (at + 1) * megabyte - 1 });
  assert.ok(resize.mock.callCount() < 40, `${resize.mock.callCount()} steps`);
  const output = new Uint8Array(1);
  for (let at = 0; at < 256; at++) {
    assert.equal(scratch.read(output, { at: (at + 1) * megabyte - 1 }), 1);
    assert.equal(output[0], at);
  }
  scratch.close();
  assert.equal(budget.available, 512 * megabyte);
});

test('truncating and closing discard buffered data and release the budget', () => {
  const file = backingFile();
  const budget = { available: 8 };
  const scratch = bufferScratchFile(file, budget);
  scratch.write(Uint8Array.of(1, 2), { at: 0 });
  scratch.truncate(0);
  assert.equal(budget.available, 8);
  const output = new Uint8Array(3);
  assert.equal(scratch.read(output, { at: 0 }), 0);
  scratch.write(Uint8Array.of(3), { at: 2 });
  assert.equal(scratch.read(output, { at: 0 }), 3);
  assert.deepEqual([...output], [0, 0, 3]);
  scratch.close();
  assert.equal(budget.available, 8);
  assert.equal(file.writes, 0);
  assert.equal(file.closed, true);
});

test('reports a stalled backing write and leaves the handle available for cleanup', () => {
  const file = backingFile();
  file.write = () => 0;
  const budget = { available: 8 };
  const scratch = bufferScratchFile(file, budget);
  scratch.write(Uint8Array.of(1, 2), { at: 0 });
  assert.throws(() => scratch.commit(), /view\.scratchFailed/);
  assert.equal(budget.available, 8);
  scratch.close();
  assert.equal(file.closed, true);
});
