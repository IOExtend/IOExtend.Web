import assert from 'node:assert/strict';
import test from 'node:test';
import { runOperation } from './wwwroot/operation-worker.js';

const MiB = 1024 * 1024;

async function runExport(t, name, format, size, readInput, response = { exitCode: 0, output: '', diagnostics: '' }) {
  const slices = [];
  const messages = [];
  const file = {
    name,
    size,
    lastModified: 0,
    slice(start, end) {
      slices.push([start, Math.min(end, size)]);
      return { start, end: Math.min(end, size) };
    },
  };
  const previousReader = globalThis.FileReaderSync;
  const previousSelf = globalThis.self;
  t.after(() => {
    globalThis.FileReaderSync = previousReader;
    globalThis.self = previousSelf;
  });
  globalThis.FileReaderSync = class {
    readAsArrayBuffer({ start, end }) {
      const bytes = new Uint8Array(end - start);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (start + i) % 251;
      return bytes.buffer;
    }
  };
  globalThis.self = { postMessage: message => messages.push(message) };

  const input = { stream_ops: {} };
  const fs = {
    mkdir() {},
    writeFile() {},
    lookupPath() { return { node: input }; },
    analyzePath() { return { exists: true }; },
    stat() { return { size: 1 }; },
    readFile() { return Uint8Array.of(1); },
  };
  const runtime = {
    Module: { FS: fs },
    setModuleImports() {},
    getConfig() { return {}; },
    async getAssemblyExports() {
      return {
        Runner: {
          Run() {
            readInput?.((position, count) => {
              const destination = new Uint8Array(count);
              const read = input.stream_ops.read(null, destination, 0, count, position);
              return [...destination.subarray(0, read)];
            });
            return JSON.stringify(response);
          },
        },
      };
    },
  };
  const dotnet = {
    withEnvironmentVariable() { return this; },
    withModuleConfig() { return this; },
    async create() { return runtime; },
  };
  await runOperation(dotnet, { file, format });
  const result = messages.at(-1);
  if (response.exitCode !== 0) return result;
  assert.ok(result?.file instanceof File, JSON.stringify(result));
  return slices;
}

test('reads an IFC input across 2 GiB, reuses the last window and handles the file end', async t => {
  const boundary = 2 ** 31;
  const size = boundary + 11;
  const slices = await runExport(t, 'model.rvt', 'ifc', size, read => {
    assert.deepEqual(read(boundary - 2, 8), Array.from({ length: 8 }, (_, i) => (boundary - 2 + i) % 251));
    assert.deepEqual(read(size - 3, 8), Array.from({ length: 3 }, (_, i) => (size - 3 + i) % 251));
    assert.deepEqual(read(size, 8), []);
  });
  assert.deepEqual(slices, [[boundary - 4 * MiB, boundary], [boundary, size]]);
});

test('Revit IFC with parameters keeps four 4 MiB windows and evicts the least recently used', async t => {
  const slices = await runExport(t, 'model.rfa', 'ifc-parameters', 24 * MiB, read => {
    for (const start of [0, 4, 8, 12, 0, 16, 4]) read(start * MiB, 1);
  });
  assert.deepEqual(slices, [0, 4, 8, 12, 16, 4].map(start => [start * MiB, (start + 4) * MiB]));
});

test('Navisworks IFC keeps the smaller input window', async t => {
  const slices = await runExport(t, 'model.nwc', 'ifc', MiB, read => {
    assert.deepEqual(read(0, 1), [0]);
  });
  assert.deepEqual(slices, [[0, 64 * 1024]]);
});

test('Revit HTML uses the larger input window', async t => {
  const slices = await runExport(t, 'model.rvt', 'html', 8 * MiB, read => {
    assert.deepEqual(read(0, 1), [0]);
  });
  assert.deepEqual(slices, [[0, 4 * MiB]]);
});

test('shows the kernel error when the CLI prints a report path afterward', async t => {
  const error = 'error: The target schema is missing a required class.';
  const diagnostics = `${error}\nReport written to /result/downgrade.json\n`;
  const result = await runExport(t, 'model.rvt', 'ifc', MiB, undefined, { exitCode: 5, output: '', diagnostics });
  assert.equal(result.error, error);
  assert.equal(result.diagnostics, diagnostics.trim());
});
