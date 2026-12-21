import assert from 'node:assert/strict';
import test from 'node:test';
import { createInputReader } from './wwwroot/input-reader.js';

const page = 64 * 1024;
const MiB = 1024 * 1024;

function input(size, largeWindow = true, containerBudget = 0) {
  const ranges = [];
  const observed = [];
  const file = { size, slice: (start, end) => ({ start, end }) };
  const reader = {
    readAsArrayBuffer({ start, end }) {
      ranges.push([start, end]);
      const bytes = new Uint8Array(end - start);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (start + i) % 251;
      return bytes.buffer;
    },
  };
  const read = createInputReader(file, reader, largeWindow, count => observed.push(count), containerBudget);
  function check(position, count = 1) {
    const bytes = new Uint8Array(count + 2).fill(255);
    assert.equal(read(position, bytes, 1, count), true);
    assert.equal(bytes[0], 255);
    assert.equal(bytes.at(-1), 255);
    for (let i = 0; i < count; i++) assert.equal(bytes[1 + i], (position + i) % 251);
  }
  return { check, read, ranges, observed };
}

test('borrows scratch space for the container walk and drops it before ordinary reads', () => {
  const { check, read, observed } = input(64 * MiB, true, 24 * MiB);
  const sector = 512 * 1024;
  check(0);
  for (let i = 5; i <= 42; i++) check(i * MiB + 1);
  check(0);
  assert.deepEqual(observed, [4 * MiB, ...Array(38).fill(sector)]);
  // Revisiting the first block makes the sector at 5 MiB the next eviction.
  for (let i = 43; i <= 45; i++) check(i * MiB);
  const before = observed.length;
  check(5 * MiB);
  assert.equal(observed.length, before + 1);

  read.finishContainer();
  check(45 * MiB + page - 1, 4);
  assert.deepEqual(observed.slice(-2), [page, page * 2]);
  read.finishContainer();
  const after = observed.length;
  check(45 * MiB);
  assert.equal(observed.length, after);
});

test('small files and small-window readers retain their existing cache', () => {
  for (const [size, large] of [[16 * MiB, true], [64 * MiB, false]]) {
    const { check, read, observed } = input(size, large, 32 * MiB);
    check(3 * page);
    read.finishContainer();
    check(3 * page);
    assert.deepEqual(observed, [page]);
  }
});

test('reads distant sectors once and doubles consecutive windows without reading through a cached page', () => {
  const { check, ranges, observed } = input(64 * MiB);
  const start = 16 * MiB;
  check(start + 5 * page);
  check(start);
  check(start + page - 1, 4);
  check(start + 3 * page);
  check(start + 5 * page - 2, 4);
  assert.deepEqual(observed, [page, page, 2 * page, 2 * page]);
  assert.deepEqual(ranges.at(-1), [start + 3 * page, start + 5 * page]);
});

test('keeps sparse ranges in the byte budget when scanning and evicts entire windows', () => {
  const { check, observed } = input(64 * MiB);
  check(0);
  for (let i = 1; i <= 8; i++) check(i * 6 * MiB + 1);
  for (let i = 1; i <= 8; i++) check(i * 6 * MiB + 2);
  assert.deepEqual(observed, [4 * MiB, ...Array(8).fill(page)]);
  for (let at = 0; at < 16 * MiB; at += page) check(32 * MiB + at);
  assert.equal(Math.max(...observed), 4 * MiB);
  const calls = observed.length;
  check(5 * page);
  assert.equal(observed.length, calls + 1);
  assert.equal(observed.at(-1), page);
});

test('keeps the small window on sequential reads and stops exactly at EOF', () => {
  const size = 3 * page + 2;
  const { check, observed, read } = input(size, false);
  check(page - 3, 2 * page + 5);
  check(size, 0);
  assert.equal(read(size, new Uint8Array(1), 0, 1), false);
  assert.equal(read(-1, new Uint8Array(1), 0, 1), false);
  assert.equal(read(0, new Uint8Array(1), 0, -1), false);
  assert.equal(read(NaN, new Uint8Array(1), 0, 1), false);
  assert.deepEqual(observed, [page, page, page, 2]);
});

test('reads the last two pages of a 2 GiB input without wrapping or reading past EOF', () => {
  const size = 2 ** 31;
  const { check, read, ranges } = input(size);
  check(size - page - 1, 2);
  check(size - 1);
  check(size, 0);
  assert.equal(read(size - 1, new Uint8Array(2), 0, 2), false);
  assert.deepEqual(ranges, [[size - 2 * page, size - page], [size - page, size]]);
});

test('keeps offsets across the signed 32-bit boundary when a final page is short', () => {
  const boundary = 2 ** 31;
  const { check, ranges } = input(boundary + 3);
  check(boundary - 1, 4);
  check(boundary + 2);
  assert.deepEqual(ranges, [[boundary - page, boundary], [boundary, boundary + 3]]);
});

test('respects the 2 GiB boundary on both sides of the cache switch', () => {
  const boundary = 2 ** 31;
  for (const tail of [0, 3]) {
    const { check, read, ranges } = input(boundary + tail, true, 24 * MiB);
    for (const width of [512 * 1024, page]) {
      const start = tail ? boundary : boundary - width;
      check(start - 1, 1 + (tail || width));
      assert.deepEqual(ranges.slice(-2), [[start - width, start], [start, boundary + tail]]);
      assert.equal(read(boundary + tail, new Uint8Array(1), 0, 1), false);
      read.finishContainer();
    }
  }
});

test('rejects short reads without caching them or counting bytes that never arrived', () => {
  const file = { size: 8, slice: (start, end) => ({ start, end }) };
  let short = true;
  const reader = { readAsArrayBuffer: () => new ArrayBuffer(short ? 7 : 8) };
  const observed = [];
  const read = createInputReader(file, reader, true, bytes => observed.push(bytes));
  assert.equal(read(0, new Uint8Array(1), 0, 1), false);
  short = false;
  assert.equal(read(0, new Uint8Array(1), 0, 1), true);
  assert.deepEqual(observed, [8]);
});

test('reuses prefetched windows through unpack and returns the borrowed scratch space once', async () => {
  const budget = { available: 24 * MiB };
  const calls = [];
  const file = {
    size: 2 ** 31,
    slice(start, end) {
      return { start, end, async arrayBuffer() {
        calls.push([start, end]);
        return new Uint8Array(end - start).fill(start / (4 * MiB) + 1).buffer;
      } };
    },
  };
  const sync = [];
  const reader = { readAsArrayBuffer({ start, end }) {
    sync.push(start);
    return new Uint8Array(end - start).fill(3).buffer;
  } };
  const observed = [];
  const read = createInputReader(file, reader, true, size => observed.push(size), budget.available);
  await read.prefetch(budget);
  assert.deepEqual(calls, [[0, 4 * MiB], [4 * MiB, 8 * MiB]]);
  assert.equal(budget.available, 16 * MiB);
  const out = new Uint8Array(4);
  assert.ok(read(4 * MiB - 1, out, 1, 2));
  assert.deepEqual([...out], [0, 1, 2, 0]);
  read.finishContainer();
  assert.ok(read(8 * MiB - 1, out, 1, 2));
  assert.deepEqual([...out], [0, 2, 3, 0]);
  assert.deepEqual(sync, [8 * MiB]);
  assert.deepEqual(observed, [4 * MiB, 4 * MiB, page]);
  assert.ok(read(0, out, 0, 1));
  read.releasePrefix();
  read.releasePrefix();
  assert.equal(budget.available, 24 * MiB);
  assert.ok(read(0, out, 0, 1));
  assert.deepEqual(sync, [8 * MiB, 0]);
});

test('a short asynchronous read releases earlier windows and fails the open', async () => {
  const budget = { available: 24 * MiB };
  const file = { size: 64 * MiB, slice: (start, end) => ({
    arrayBuffer: async () => new ArrayBuffer(end - start - (start ? 1 : 0)),
  }) };
  const read = createInputReader(file, {}, true, undefined, budget.available);
  await assert.rejects(read.prefetch(budget), /view.rangeRead/);
  assert.equal(budget.available, 24 * MiB);
});

test('prefetch leaves small, unpooled and synchronous-only readers unchanged', async () => {
  for (const [size, available] of [[16 * MiB, 24 * MiB], [64 * MiB, 0], [64 * MiB, 24 * MiB]]) {
    const budget = { available };
    const { check, read, observed } = input(size, true, available);
    await read.prefetch(budget);
    read.releasePrefix();
    assert.equal(budget.available, available);
    check(0);
    assert.deepEqual(observed, [4 * MiB]);
  }
});
