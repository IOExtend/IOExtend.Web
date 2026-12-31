import assert from 'node:assert/strict';
import test from 'node:test';
import { indexProperties, readProperties } from './wwwroot/element-properties.js';

function propertyFile(elements) {
  const parts = elements.flatMap(([id, body]) => {
    const json = Buffer.from(body), prefix = Buffer.alloc(12);
    prefix.writeBigInt64LE(id);
    prefix.writeInt32LE(json.length, 8);
    return [prefix, json];
  });
  const bytes = Buffer.concat(parts);
  return {
    bytes, blob: new Blob([bytes]),
    read: (target, { at }) => { const part = bytes.subarray(at, at + target.length); target.set(part); return part.length; },
  };
}

test('finds the properties of each element by its ID', async () => {
  const large = 9007199254740993n;
  const file = propertyFile([
    [7n, '{"id":"7","properties":{"Размеры":{"Длина":"1 м"}}}'],
    [large, `{"id":"${large}","properties":{}}`],
  ]);
  const source = { file: file.blob, index: indexProperties(file, file.bytes.length) };
  assert.deepEqual(await readProperties(source, '7'), { Размеры: { Длина: '1 м' } });
  assert.deepEqual(await readProperties(source, large.toString()), {});
  assert.deepEqual(await readProperties(source, '8'), {});
  assert.equal(indexProperties(file, 0).size, 0);
});

test('rejects truncated records and a record of another element', async () => {
  const file = propertyFile([[7n, '{"id":"8","properties":{}}']]);
  for (const size of [5, file.bytes.length - 1])
    assert.throws(() => indexProperties({ read: (target, { at }) => file.read(target.subarray(0, Math.max(0, size - at)), { at }) }, size));
  const source = { file: file.blob, index: indexProperties(file, file.bytes.length) };
  await assert.rejects(readProperties(source, '7'), /Mismatched/);
  await assert.rejects(readProperties(source, '7', AbortSignal.abort()), { name: 'AbortError' });
});

test('shows a placed solid’s own properties and the properties of its owner', async () => {
  const owner = 9007199254740993n;
  const file = propertyFile([
    [owner, `{"id":"${owner}","name":"Wall","properties":{"Element":{"Rating":"2h"}}}`],
    [7n, '{"id":"7","properties":{"Element":{"Rating":"leaf"}}}'],
  ]);
  const link = Buffer.alloc(20);
  link.writeBigInt64LE(7n);
  link.writeBigInt64LE(owner, 12);
  const blob = new Blob([file.blob, link]);
  const read = (target, { at }) => {
    if (at < file.bytes.length) return file.read(target, { at });
    const part = link.subarray(at - file.bytes.length, at - file.bytes.length + target.length);
    target.set(part);
    return part.length;
  };
  const index = indexProperties({ read }, blob.size);
  assert.deepEqual(await readProperties({ file: blob, index }, '7'), {
    Element: { Rating: 'leaf' }, 'Wall · Element': { Rating: '2h' },
  });
  assert.throws(() => indexProperties({ read }, blob.size - 1), /view.scratchFailed/);
});
