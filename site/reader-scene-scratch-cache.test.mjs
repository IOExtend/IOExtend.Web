import assert from 'node:assert/strict';
import test from 'node:test';
import { bufferScratchFile, cacheSceneScratch } from './wwwroot/reader-scratch.js';

const pageBytes = 64 * 1024;

function backing(maxTransfer = 1013) {
  const data = new Map();
  let size = 0;
  return {
    closed: false,
    reads: 0,
    writes: 0,
    read(bytes, { at }) {
      this.reads++;
      const count = Math.max(0, Math.min(bytes.length, maxTransfer, size - at));
      for (let i = 0; i < count; i++) bytes[i] = data.get(at + i) ?? 0;
      return count;
    },
    write(bytes, { at }) {
      this.writes++;
      const count = Math.min(bytes.length, maxTransfer);
      for (let i = 0; i < count; i++) if (bytes[i]) data.set(at + i, bytes[i]); else data.delete(at + i);
      if (count) size = Math.max(size, at + count);
      return count;
    },
    truncate(length) {
      for (const offset of data.keys()) if (offset >= length) data.delete(offset);
      size = length;
    },
    close() { this.closed = true; },
  };
}

function read(file, at, length) {
  const bytes = new Uint8Array(length);
  const count = file.read(bytes, { at });
  return Array.from(bytes.subarray(0, count));
}

test('mixed reads, partial device transfers and holes across the 2 GiB offset boundary', () => {
  const disk = backing();
  const file = cacheSceneScratch(disk);
  const large = 2 ** 31;
  assert.equal(file.write(Uint8Array.of(7, 4, 5), { at: large - 1 }), 3);
  assert.equal(file.write(Uint8Array.of(9), { at: large }), 1);
  assert.deepEqual(read(file, large - 3, 8), [0, 0, 7, 9, 5]);
  assert.equal(disk.writes, 0);

  file.flush();
  assert.deepEqual(read(disk, large - 3, 8), [0, 0, 7, 9, 5]);
  file.truncate(large);
  file.truncate(large + 3);
  assert.deepEqual(read(file, large - 2, 6), [0, 7, 0, 0, 0]);
  file.close();
  assert(disk.closed);
});

test('dirty eviction and buffered rewrites preserve the disk and match an independent reference', () => {
  const disk = backing(5);
  const file = cacheSceneScratch(disk);
  const expected = new Map();
  for (let i = 0; i < 145; i++) {
    const at = i * pageBytes + 126;
    const bytes = Uint8Array.of(i + 1, i + 2, i + 3);
    file.write(bytes, { at });
    expected.set(at, Array.from(bytes));
  }
  assert(disk.writes >= 17);

  for (const [at, bytes] of expected) assert.deepEqual(read(file, at, 3), bytes);
  file.write(Uint8Array.of(11, 12), { at: 126 });
  const starts = read(file, 126, 3);
  assert.deepEqual(starts, [11, 12, 3]);
  file.commit();
  assert.deepEqual(read(disk, 126, 3), starts);
  file.truncate(0);
  file.write(Uint8Array.of(2), { at: 3 });
  assert.deepEqual(read(file, 0, 5), [0, 0, 0, 2]);
  file.close();
  assert.deepEqual(read(disk, 0, 5), [0, 0, 0, 2]);
});

test('an initial spill goes straight to storage and subsequent partial updates preserve its bytes', () => {
  const disk = backing(2 * pageBytes);
  const file = cacheSceneScratch(disk, 2);
  const bytes = new Uint8Array(3 * pageBytes + 1);
  bytes.set([1, 2, 3], pageBytes - 1);
  bytes[bytes.length - 1] = 4;
  assert.equal(file.write(bytes, { at: 0 }), bytes.length);
  assert.equal(disk.writes, 2);
  assert.equal(disk.reads, 0);
  file.write(Uint8Array.of(9), { at: pageBytes });
  assert.deepEqual(read(file, pageBytes - 1, 3), [1, 9, 3]);
  assert.deepEqual(read(file, bytes.length - 2, 4), [0, 4]);
  file.close();
  assert.deepEqual(read(disk, pageBytes - 1, 3), [1, 9, 3]);
});

test('initial writes from resizable or growable memory use fixed-length pages for storage', () => {
  for (const BufferType of [ArrayBuffer, SharedArrayBuffer]) {
    const disk = backing(pageBytes);
    const write = disk.write.bind(disk);
    disk.write = (bytes, options) => {
      assert.ok(!bytes.buffer.resizable && !bytes.buffer.growable);
      return write(bytes, options);
    };
    const file = cacheSceneScratch(disk, 1);
    const bytes = new Uint8Array(new BufferType(pageBytes, { maxByteLength: 2 * pageBytes }));
    bytes[0] = 42;
    assert.equal(file.write(bytes, { at: 0 }), pageBytes);
    bytes[0] = 0;
    file.close();
    assert.deepEqual(read(disk, 0, 1), [42]);
  }
});

test('a stalled initial spill exposes only the bytes that reached storage', () => {
  const disk = backing();
  const write = disk.write.bind(disk);
  disk.write = (bytes, options) => options.at ? 0 : write(bytes.subarray(0, 1), options);
  const file = cacheSceneScratch(disk, 1);
  const bytes = new Uint8Array(pageBytes);
  bytes[0] = 5;
  assert.throws(() => file.write(bytes, { at: 0 }), /view\.scratchFailed/);
  assert.deepEqual(read(file, 0, 2), [5]);
  file.close();
  assert(disk.closed);
});

test('spilled storage reuses full pages within the shared budget until reset', () => {
  const disk = backing(4 * pageBytes);
  const capacity = 3 * pageBytes + 2;
  const budget = { available: capacity };
  const file = bufferScratchFile(cacheSceneScratch(disk, 1), budget);
  const bytes = new Uint8Array(capacity);
  bytes.set([2, 3, 4], 2 * pageBytes - 1);
  bytes.set([5, 6], 3 * pageBytes);
  file.write(bytes, { at: 0 });
  file.commit();
  assert.equal(budget.available, 0);
  assert.equal(disk.writes, 1);
  bytes.fill(7);
  assert.deepEqual(read(file, 2 * pageBytes - 1, 3), [2, 3, 4]);
  assert.equal(disk.reads, 0);
  // The partial final page has to be fetched, evicting the oldest full page.
  assert.deepEqual(read(file, 3 * pageBytes, 3), [5, 6]);
  assert.equal(disk.reads, 1);
  file.write(Uint8Array.of(8), { at: 2 * pageBytes });
  assert.deepEqual(read(file, 0, 1), [0]);
  assert.deepEqual(read(file, 2 * pageBytes, 2), [8, 4]);
  assert.equal(disk.reads, 2);
  file.truncate(1);
  assert.equal(budget.available, capacity);
  file.truncate(0);
  assert.deepEqual(read(file, 0, 1), []);
  file.close();
  assert.equal(budget.available, capacity);
});

test('a full cache survives a failed eviction and returns the shared budget on close', () => {
  const budget = { available: 2 * pageBytes };
  const disk = backing(2 * pageBytes);
  const file = bufferScratchFile(cacheSceneScratch(disk, 1), budget);
  file.write(new Uint8Array(2 * pageBytes), { at: 0 });
  file.write(Uint8Array.of(3), { at: 2 * pageBytes });
  assert.equal(budget.available, 0);
  file.write(Uint8Array.of(4), { at: pageBytes });
  const write = disk.write;
  disk.write = () => 0;
  assert.throws(() => read(file, 0, 1), /view\.scratchFailed/);
  assert.deepEqual(read(file, 2 * pageBytes, 1), [3]);
  disk.write = write;
  file.close();
  assert.equal(budget.available, 2 * pageBytes);
  assert.deepEqual(read(disk, pageBytes, 1), [4]);
  assert.deepEqual(read(disk, 2 * pageBytes, 1), [3]);
});

test('a retry after a failed read stays within the original spill buffer', () => {
  const budget = { available: 2 * pageBytes };
  const disk = backing(2 * pageBytes);
  const file = bufferScratchFile(cacheSceneScratch(disk, 1), budget);
  const seed = new Uint8Array(2 * pageBytes);
  seed[0] = 8;
  file.write(seed, { at: 0 });
  file.write(Uint8Array.of(7), { at: 2 * pageBytes });
  const load = disk.read.bind(disk);
  const buffers = [];
  disk.read = (bytes, options) => {
    buffers.push(bytes.buffer);
    return buffers.length === 1 ? 0 : load(bytes, options);
  };
  assert.throws(() => read(file, 0, 1), /view\.scratchFailed/);
  assert.deepEqual(read(file, 0, 1), [8]);
  assert.equal(buffers.length, 2);
  assert.strictEqual(buffers[1], buffers[0]);
  file.close();
  assert.equal(budget.available, 2 * pageBytes);
});

test('retrying a large initial write replaces dirty bytes left by a failed eviction', () => {
  const disk = backing(pageBytes);
  const file = cacheSceneScratch(disk, 1);
  const write = disk.write;
  disk.write = () => 0;
  assert.throws(() => file.write(Uint8Array.of(7, 8), { at: pageBytes - 1 }), /view\.scratchFailed/);
  disk.write = write;
  file.write(new Uint8Array(pageBytes), { at: 0 });
  assert.deepEqual(read(file, pageBytes - 1, 1), [0]);
  file.close();
  assert.deepEqual(read(disk, pageBytes - 1, 1), [0]);
});

test('temporary scene close discards pending writes but still persists eviction and commit', () => {
  const disk = backing(pageBytes);
  const file = cacheSceneScratch(disk, 1, { discardOnClose: true });
  file.write(Uint8Array.of(1), { at: 0 });
  file.write(Uint8Array.of(2), { at: pageBytes });
  assert.deepEqual(read(disk, 0, 1), [1]);
  file.commit();
  assert.deepEqual(read(disk, pageBytes, 1), [2]);
  file.write(Uint8Array.of(3), { at: pageBytes });
  assert.deepEqual(read(file, pageBytes, 1), [3]);
  const writes = disk.writes;
  file.close();
  assert.equal(disk.writes, writes);
  assert.deepEqual(read(disk, pageBytes, 1), [2]);
  assert.ok(disk.closed);
});

test('temporary scene close releases reused spill pages without writing them back', () => {
  const budget = { available: 2 * pageBytes };
  const disk = backing(2 * pageBytes);
  const file = bufferScratchFile(cacheSceneScratch(disk, 1, { discardOnClose: true }), budget);
  file.write(new Uint8Array(2 * pageBytes), { at: 0 });
  file.write(Uint8Array.of(42), { at: 2 * pageBytes });
  assert.deepEqual(read(file, 2 * pageBytes, 1), [42]);
  assert.equal(budget.available, 0);
  const writes = disk.writes;
  file.close();
  assert.equal(disk.writes, writes);
  assert.equal(budget.available, 2 * pageBytes);
  assert.ok(disk.closed);
});

test('coalesces alternating writes and reads to a hot scene page', () => {
  const disk = backing(pageBytes);
  const file = cacheSceneScratch(disk);
  for (let i = 0; i < 1024; i++) {
    const at = i * 8;
    file.write(Uint8Array.of(12, 17, 8), { at });
    assert.deepEqual(read(file, at, 3), [12, 17, 8]);
  }
  assert.equal(disk.reads, 0);
  assert.equal(disk.writes, 0);
  file.close();
  assert.equal(disk.writes, 1);
});
