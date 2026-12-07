import assert from 'node:assert/strict';
import test from 'node:test';
import { createResultStorage } from './wwwroot/operation-result-storage.js';

const output = '/result/model.rvt';

function fakeStorage(t) {
  const previous = globalThis.FileSystemFileHandle;
  globalThis.FileSystemFileHandle = class { createSyncAccessHandle() {} };
  t.after(() => { globalThis.FileSystemFileHandle = previous; });
  const nodes = new Map();
  const handles = [];
  const fs = {
    isFile: mode => mode === 1,
    mknod(path) {
      const node = {
        usedBytes: 0,
        node_ops: { setattr(target, attrs) { Object.assign(target, attrs); } },
        stream_ops: { llseek() {} },
      };
      nodes.set(path, node);
      return node;
    },
    unlink(path) { nodes.delete(path); },
    rename(from, to) { nodes.set(to, nodes.get(from)); nodes.delete(from); },
    analyzePath(path) { return { object: nodes.get(path) }; },
    lookupPath(path) { return { node: nodes.get(path) }; },
  };
  const directory = {
    async getFileHandle() {
      const bytes = new Map();
      const file = { size: 0, closeCount: 0, writeCount: 0 };
      const handle = {
        close() { file.closeCount++; },
        flush() {},
        read(target, { at }) {
          const count = Math.min(target.length, file.size - at);
          for (let i = 0; i < count; i++) target[i] = bytes.get(at + i) ?? 0;
          return count;
        },
        write(data, { at }) {
          file.writeCount++;
          const count = Math.min(2, data.length);
          for (let i = 0; i < count; i++) bytes.set(at + i, data[i]);
          file.size = Math.max(file.size, at + count);
          return count;
        },
        truncate(length) {
          for (const at of bytes.keys()) if (at >= length) bytes.delete(at);
          file.size = length;
        },
      };
      handles.push(file);
      return {
        async createSyncAccessHandle() { return handle; },
        async getFile() {
          assert.equal(file.closeCount, 1);
          const data = new Uint8Array(file.size);
          handle.read(data, { at: 0 });
          return new File([data], 'stored');
        },
      };
    },
  };
  return { directory, fs, handles };
}

test('a verified temporary result survives rename and partial writes', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const storage = await createResultStorage(fs, output, directory, 2, [], true);
  const temporary = '/result/.model.rvt.first.tmp';
  const deleted = fs.mknod('/result/.model.rvt.deleted.tmp', 1);
  deleted.stream_ops.write(null, Uint8Array.of(1, 1, 1), 0, 3, 0);
  fs.unlink('/result/.model.rvt.deleted.tmp');
  const node = fs.mknod(temporary, 1);
  assert.equal(node.stream_ops.write(null, Uint8Array.of(3, 4, 5), 0, 3, 2), 3);
  node.node_ops.setattr(node, { size: 4, mode: 7 });
  assert.equal(node.mode, 7);
  fs.rename(temporary, output);
  const result = await storage.result('finished.rvt');
  assert.equal(result.name, 'finished.rvt');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [0, 0, 3, 4]);
  storage.close();
  assert.deepEqual(handles.map(file => file.closeCount), [1, 1]);
});

test('offsets above 2 GiB remain seekable without allocating the intervening data', async t => {
  const { fs, directory } = fakeStorage(t);
  const storage = await createResultStorage(fs, output, directory, 1, [], true);
  const node = fs.mknod(output, 1);
  const position = 2 ** 31 + 7;
  assert.equal(node.stream_ops.write(null, Uint8Array.of(7, 8, 9), 0, 3, position), 3);
  assert.equal(node.usedBytes, position + 3);
  const read = new Uint8Array(5);
  assert.equal(node.stream_ops.read(null, read, 1, 4, position - 1), 4);
  assert.deepEqual([...read], [0, 0, 7, 8, 9]);
  storage.close();
});

test('downgrade writes coalesce and interleaved reads see the current bytes after eviction', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const storage = await createResultStorage(fs, output, directory, 1, [], true);
  const node = fs.mknod(output, 1);
  const write = (at, value) => node.stream_ops.write(null, Uint8Array.of(value), 0, 1, at);
  const read = (at, length) => {
    const destination = new Uint8Array(length);
    assert.equal(node.stream_ops.read(null, destination, 0, length, at), length);
    return [...destination];
  };

  for (let at = 0; at < 20; at++) write(at, at + 1);
  assert.equal(handles[0].writeCount, 0);
  assert.deepEqual(read(0, 3), [1, 2, 3]);
  node.stream_ops.fsync();
  assert.equal(handles[0].writeCount, 10);

  const page = 256 * 1024;
  write(0, 77);
  for (let i = 1; i <= 4; i++) write(i * page, 20 + i);
  assert.deepEqual(read(0, 3), [77, 2, 3]);
  assert.deepEqual(read(page - 1, 2), [0, 21]);
  assert.equal(node.usedBytes, 4 * page + 1);
  storage.close();
});

test('a Navisworks atomic export stays in OPFS after its temporary file is renamed', async t => {
  const { fs, directory } = fakeStorage(t);
  const glb = '/result/model.glb';
  const storage = await createResultStorage(fs, glb, directory, 1);
  const temporary = '/result/nwcio-0123456789abcdef0123456789abcdef.tmp';
  fs.mknod('/result/unrelated.tmp', 1);
  const node = fs.mknod(temporary, 1);
  node.stream_ops.write(null, Uint8Array.of(0x67, 0x6c, 0x54, 0x46), 0, 4, 0);
  fs.rename(temporary, glb);
  const result = await storage.result('finished.glb');
  assert.equal(result.name, 'finished.glb');
  assert.equal(await result.text(), 'glTF');
});

test('operation scratch uses OPFS and can be cleared before downloading the result', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const path = '/scratch/export';
  const storage = await createResultStorage(fs, output, directory, 1, [path]);
  const scratch = fs.mknod(path, 1);
  scratch.stream_ops.write(null, Uint8Array.of(1, 2), 0, 2, 0);
  const result = fs.mknod(output, 1);
  result.stream_ops.write(null, Uint8Array.of(3), 0, 1, 0);
  fs.unlink(path);
  assert.deepEqual(handles.map(file => file.size), [0, 1]);
  assert.equal(handles[0].writeCount, 0);
  assert.deepEqual([...new Uint8Array(await (await storage.result('result.rvt')).arrayBuffer())], [3]);
});

test('partition scratch batches neighbouring writes and reads pending bytes and sparse gaps', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const path = '/scratch/partitions';
  const storage = await createResultStorage(fs, output, directory, 1, [path]);
  const node = fs.mknod(path, 1);
  function write(at, values) {
    assert.equal(node.stream_ops.write(null, Uint8Array.from(values), 0, values.length, at), values.length);
  }
  function read(at, length) {
    const bytes = new Uint8Array(length);
    assert.equal(node.stream_ops.read(null, bytes, 0, length, at), length);
    return [...bytes];
  }

  for (let at = 0; at < 10; at++) write(at, [at + 1]);
  write(7, [17, 18]);
  assert.deepEqual(read(6, 4), [7, 17, 18, 10]);
  assert.equal(handles[0].writeCount, 0);

  const distant = 2 ** 31 + 7;
  write(distant, [11, 12, 13]);
  assert.equal(handles[0].writeCount, 5);
  assert.deepEqual(read(0, 2), [1, 2]);
  assert.equal(handles[0].writeCount, 5);
  assert.deepEqual(read(distant - 2, 5), [0, 0, 11, 12, 13]);
  assert.equal(handles[0].writeCount, 7);

  write(distant + 3, [14]);
  node.node_ops.setattr(node, { size: distant + 2 });
  assert.deepEqual(read(distant, 2), [11, 12]);
  storage.close();
});

test('export scratch keeps rewrites to separate archive pages pending', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const path = '/scratch/export';
  const storage = await createResultStorage(fs, output, directory, 1, [path]);
  const { stream_ops: stream } = fs.mknod(path, 1);
  const distant = 512 * 1024 + 5;
  stream.write(null, Uint8Array.of(1, 2), 0, 2, 0);
  stream.write(null, Uint8Array.of(3), 0, 1, distant);
  stream.write(null, Uint8Array.of(4), 0, 1, 0);

  const result = new Uint8Array(2);
  assert.equal(stream.read(null, result, 0, 2, 0), 2);
  assert.deepEqual([...result], [4, 2]);
  assert.equal(stream.read(null, result, 0, 2, distant - 1), 2);
  assert.deepEqual([...result], [0, 3]);
  assert.equal(handles[0].writeCount, 0);

  stream.fsync();
  assert.equal(handles[0].writeCount, 2);
  assert.equal(handles[0].size, distant + 1);
  fs.unlink(path);
  storage.close();
  assert.equal(handles[0].size, 0);
  assert.equal(handles[0].closeCount, 1);
});

for (const [size, memory, pageLimit] of [
  [1024 ** 3, 8, 512],
  [1024 ** 3 - 1, 8, 128],
  [1024 ** 3, 4, 128],
  [1024 ** 3, undefined, 128],
]) {
  test(`scene export cache bounds for size ${size} and device memory ${memory}`, async t => {
    const { fs, directory, handles } = fakeStorage(t);
    t.mock.getter(globalThis, 'navigator', () => ({ deviceMemory: memory }));
    const path = '/scratch/export';
    const storage = await createResultStorage(fs, output, directory, 1, [path], false, size);
    try {
      const { stream_ops: stream } = fs.mknod(path, 1);
      for (let page = 0; page < pageLimit; page++)
        stream.write(null, Uint8Array.of(1), 0, 1, page * 64 * 1024);

      assert.equal(handles[0].writeCount, 0);
      const nextPage = pageLimit * 64 * 1024;
      stream.write(null, Uint8Array.of(2), 0, 1, nextPage);
      assert.equal(handles[0].writeCount, 1);
      const result = new Uint8Array(1);
      assert.equal(stream.read(null, result, 0, 1, nextPage), 1);
      assert.equal(result[0], 2);
    } finally {
      storage.close();
    }
  });
}

test('an unavailable OPFS handle closes the earlier handles before falling back', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const original = fs.mknod;
  const open = directory.getFileHandle;
  directory.getFileHandle = async name => {
    if (name === '1') throw new DOMException('Storage unavailable', 'NotAllowedError');
    return open(name);
  };
  assert.equal(await createResultStorage(fs, output, directory, 2), undefined);
  assert.equal(fs.mknod, original);
  assert.deepEqual(handles.map(file => file.closeCount), [1]);
});

test('one OPFS directory retains three independent scene exports', async t => {
  const { fs, directory, handles } = fakeStorage(t);
  const paths = ['.html', '.glb', '.obj'].map(suffix => '/result/model' + suffix);
  const scratch = '/scratch/export';
  const storage = await createResultStorage(fs, paths, directory, paths.length, [scratch]);
  const temporary = fs.mknod(scratch, 1);
  temporary.stream_ops.write(null, Uint8Array.of(9), 0, 1, 0);
  const results = paths.map((path, index) => {
    const node = fs.mknod(path, 1);
    const bytes = Uint8Array.of(index + 1, index + 2, index + 3);
    node.stream_ops.write(null, bytes, 0, bytes.length, 0);
    return bytes;
  });
  fs.unlink(scratch);
  storage.close();
  for (const [index, path] of paths.entries()) {
    const file = await storage.result(path.split('/').at(-1), path);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), results[index]);
  }
  assert.deepEqual(handles.map(file => file.size), [0, 3, 3, 3]);
  assert.deepEqual(handles.map(file => file.closeCount), [1, 1, 1, 1]);
});
