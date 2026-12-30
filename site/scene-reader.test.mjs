import assert from 'node:assert/strict';
import test from 'node:test';
import { droppedFiles } from './wwwroot/dropped-files.js';
import { mountFiles } from './wwwroot/mount-files.js';

// The part of the Emscripten memory file system that the mount uses.
function memoryFs() {
  const folder = name => ({ name, contents: {}, node_ops: {} });
  const top = folder('/');
  const walk = path => path.split('/').filter(Boolean).reduce((node, name) => node.contents[name], top);
  return {
    ErrnoError: class extends Error { constructor(errno) { super(`errno ${errno}`); this.errno = errno; } },
    mkdirTree(path) {
      let node = top;
      for (const name of path.split('/').filter(Boolean)) node = node.contents[name] ??= folder(name);
    },
    writeFile(path) {
      const at = path.lastIndexOf('/');
      const parent = walk(path.slice(0, at));
      const name = path.slice(at + 1);
      try { parent.node_ops.lookup(parent, name); }
      catch { parent.contents[name] = { name, stream_ops: {} }; }
    },
    lookupPath: path => ({ node: walk(path) }),
  };
}

globalThis.FileReaderSync = class { readAsArrayBuffer(blob) { return blob.bytes; } };
function file(text, lastModified = 1) {
  const bytes = new TextEncoder().encode(text);
  return { size: bytes.length, lastModified, slice: (start, end) => ({ bytes: bytes.slice(start, end).buffer }) };
}

test('an engine reads a chosen file on demand', () => {
  const fs = memoryFs();
  let read = 0;
  mountFiles(fs, [{ file: file('geometry', 42), path: 'p/a.nwc' }], length => { read += length; }, false);
  const { node } = fs.lookupPath('/input/p/a.nwc');
  assert.equal(node.usedBytes, 8);
  assert.equal(node.mtime, 42);
  assert.equal(read, 0);

  node.stream_ops.open();
  const buffer = new Uint8Array(10);
  assert.equal(node.stream_ops.read({}, buffer, 1, 9, 3), 5);
  assert.equal(new TextDecoder().decode(buffer.subarray(1, 6)), 'metry');
  node.stream_ops.read({}, buffer, 0, 8, 0);
  assert.equal(read, 8, 'The second read comes from the cache');
  node.stream_ops.close();
  node.stream_ops.open();
  node.stream_ops.read({}, buffer, 0, 8, 0);
  assert.equal(read, 16, 'Closing the file frees its cache');
});

test('names match in any case and assemblies find moved files', () => {
  const items = ['p/all.nwf', 'p/DataStorage/Ref/A.trb', 'p/sub/Wall.nwc', 'p/one/twin.nwc', 'p/two/twin.nwc']
    .map(path => ({ file: file('x'), path }));
  const lookup = (findAnywhere, folder, name) => {
    const fs = memoryFs();
    mountFiles(fs, items, undefined, findAnywhere);
    const { node } = fs.lookupPath(folder);
    return node.node_ops.lookup(node, name).name;
  };
  assert.equal(lookup(false, '/input/p', 'datastorage'), 'DataStorage');
  assert.equal(lookup(false, '/input/p/DataStorage/Ref', 'a.TRB'), 'A.trb');
  assert.throws(() => lookup(false, '/input/p', 'wall.nwc'), { errno: 44 });
  assert.equal(lookup(true, '/input/p', 'wall.nwc'), 'Wall.nwc');
  assert.throws(() => lookup(true, '/input/p', 'twin.nwc'), { errno: 44 }, 'Two files of one name stay ambiguous');
});

test('files of one name keep their own contents', () => {
  const fs = memoryFs();
  const items = [['p/a/x.dwg', 'one'], ['p/b/x.dwg', 'three']].map(([path, text]) => ({ file: file(text), path }));
  mountFiles(fs, items, undefined, true);
  assert.deepEqual(items.map(({ path }) => fs.lookupPath('/input/' + path).node.usedBytes), [3, 5]);
});

test('case-only sibling names keep exact matches and reject an ambiguous spelling', () => {
  const fs = memoryFs();
  const items = [['Wall.nwc', 'one'], ['wall.nwc', 'three'], ['Roof.nwc', 'seven']];
  mountFiles(fs, items.map(([name, text]) => ({ file: file(text), path: `p/${name}` })), undefined, true);
  const parent = fs.lookupPath('/input/p').node;
  const lookup = name => parent.node_ops.lookup(parent, name);
  for (const [name, text] of items) {
    const node = lookup(name);
    const buffer = new Uint8Array(node.usedBytes);
    node.stream_ops.read({}, buffer, 0, buffer.length, 0);
    assert.equal(new TextDecoder().decode(buffer), text);
  }
  assert.throws(() => lookup('WALL.nwc'), { errno: 44 });
  assert.equal(lookup('ROOF.nwc').name, 'Roof.nwc');
});

test('a dropped folder is listed with its paths', async () => {
  const entry = path => ({ isFile: true, fullPath: path, file: resolve => resolve({ name: path.split('/').pop() }) });
  const batches = [[entry('/p/a.nwf')], [{
    isDirectory: true, fullPath: '/p/sub',
    createReader: () => ({ rest: [[entry('/p/sub/b.nwc')], []], readEntries(resolve) { resolve(this.rest.shift()); } }),
  }], []];
  const folder = { isDirectory: true, fullPath: '/p', createReader: () => ({ readEntries: resolve => resolve(batches.shift()) }) };
  const dropped = await droppedFiles({ files: [{ name: 'p' }], items: [{ kind: 'file', webkitGetAsEntry: () => folder }] });
  assert.deepEqual(dropped.map(({ path }) => path), ['p/a.nwf', 'p/sub/b.nwc']);

  const plain = await droppedFiles({ files: [{ name: 'a.ifc' }], items: [{ kind: 'file', webkitGetAsEntry: () => null }] });
  assert.deepEqual(plain, [{ file: { name: 'a.ifc' }, path: 'a.ifc' }]);
});
