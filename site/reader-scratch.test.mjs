import assert from 'node:assert/strict';
import test from 'node:test';
import { bufferScratchFile } from './wwwroot/reader-scratch.js';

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

const MiB = 1024 * 1024;

function partitions() {
  const bytes = new Uint8Array(5 * MiB);
  const writes = [];
  const disk = {
    write(source, { at }) {
      writes.push([at, source.length]);
      bytes.set(source, at);
      return source.length;
    },
    read(target, { at }) {
      target.set(bytes.subarray(at, at + target.length));
      return target.length;
    },
    truncate(length) { bytes.fill(0, length); },
    close() { this.closed = true; },
  };
  const budget = { available: MiB };
  const file = bufferScratchFile(disk, budget, { batchWrites: true });
  file.write(new Uint8Array(MiB), { at: 0 });
  return { file, disk, budget, writes, bytes };
}

test('consecutive partition writes reuse the released budget and take ownership of the data', () => {
  const { file, disk, budget, writes, bytes } = partitions();
  const page = new Uint8Array(64 * 1024);
  for (let i = 0; i < 17; i++)
    assert.equal(file.write(page.fill(i + 1), { at: MiB + i * page.length }), page.length);
  page.fill(99);
  assert.equal(budget.available, 0);
  assert.deepEqual(writes, [[0, MiB], [MiB, MiB]]);
  file.commit();
  file.commit();
  assert.deepEqual(writes.at(-1), [2 * MiB, page.length]);
  assert.equal(writes.length, 3);
  for (let i = 0; i < 17; i++) assert.equal(bytes[MiB + i * page.length], i + 1);
  file.close();
  assert.ok(disk.closed);
  assert.equal(budget.available, MiB);
});

test('reads, backpatches, large writes and nonzero truncation observe pending bytes', () => {
  const { file, writes, bytes } = partitions();
  file.write(Uint8Array.of(9, 8), { at: MiB + 2 });
  file.write(Uint8Array.of(7), { at: MiB + 3 });
  const out = new Uint8Array(4);
  file.read(out, { at: MiB });
  assert.deepEqual([...out], [0, 0, 9, 7]);
  file.write(Uint8Array.of(6), { at: MiB + 4 });
  file.write(new Uint8Array(MiB).fill(5), { at: MiB + 5 });
  assert.deepEqual(writes.slice(-2), [[MiB + 4, 1], [MiB + 5, MiB]]);
  file.write(Uint8Array.of(4, 3), { at: MiB + 6 });
  file.truncate(MiB + 7);
  assert.deepEqual([...bytes.subarray(MiB + 4, MiB + 8)], [6, 5, 4, 0]);
  file.close();
});

test('reset discards partition bytes and preserves the later cluster stream on commit', () => {
  const { file, writes, bytes, budget } = partitions();
  file.write(Uint8Array.of(5), { at: MiB });
  file.truncate(0);
  file.write(Uint8Array.of(1, 2), { at: 0 });
  file.write(Uint8Array.of(3), { at: 2 });
  file.commit();
  assert.deepEqual(writes, [[0, MiB], [0, 3]]);
  assert.deepEqual([...bytes.subarray(0, 4)], [1, 2, 3, 0]);
  assert.equal(bytes[MiB], 0);
  file.close();
  assert.equal(budget.available, MiB);
});

test('a short write followed by a stall propagates and can be retried', () => {
  const { file, disk, bytes } = partitions();
  file.write(Uint8Array.of(1, 2, 3), { at: MiB });
  const write = disk.write;
  disk.write = (source, options) => options.at === MiB ? write(source.subarray(0, 1), options) : 0;
  assert.throws(() => file.read(new Uint8Array(1), { at: MiB }), /view\.scratchFailed/);
  disk.write = write;
  file.commit();
  assert.deepEqual([...bytes.subarray(MiB, MiB + 3)], [1, 2, 3]);
  file.close();
});

test('batching never borrows memory reserved by another stream', () => {
  const budget = { available: 2 };
  const disk = backingFile();
  const file = bufferScratchFile(disk, budget, { batchWrites: true });
  file.write(Uint8Array.of(8, 9), { at: 0 });
  file.write(Uint8Array.of(7), { at: 2 });
  assert.equal(budget.available, 2);
  assert.deepEqual([...disk.bytes.subarray(0, 3)], [8, 9, 7]);
  file.close();
});
