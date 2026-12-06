import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheSceneScratch } from './wwwroot/reader-scratch.js';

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
