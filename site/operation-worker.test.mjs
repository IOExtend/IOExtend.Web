import assert from 'node:assert/strict';
import test from 'node:test';
import { eligibleRecordWorkerCount, runOperation } from './wwwroot/operation-worker.js';

const MiB = 1024 * 1024;

test('increases the downgrade record pool for large models on a wide host', t => {
  const previousIsolation = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
  t.after(() => {
    if (previousIsolation) Object.defineProperty(globalThis, 'crossOriginIsolated', previousIsolation);
    else delete globalThis.crossOriginIsolated;
  });
  Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: true });
  const hardware = { hardwareConcurrency: 24, deviceMemory: 8 };
  t.mock.getter(globalThis, 'navigator', () => hardware);

  assert.equal(eligibleRecordWorkerCount(true, 1024 * MiB), 8);
  assert.equal(eligibleRecordWorkerCount(true, 1024 * MiB - 1), 4);
  hardware.hardwareConcurrency = 23;
  assert.equal(eligibleRecordWorkerCount(true, 1024 * MiB), 4);
  hardware.deviceMemory = 4;
  assert.equal(eligibleRecordWorkerCount(true, 1024 * MiB), 2);
  hardware.hardwareConcurrency = 1;
  assert.equal(eligibleRecordWorkerCount(true, 1024 * MiB), 0);
});

async function run(t, name, format, size, readInput, response = { exitCode: 0, output: '', diagnostics: '' }, options = {}) {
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
          ReadRevitVersion() { return 2026; },
          RunDowngradeWithCompression: options.runWithCompression,
          RunDowngradeWithRecordWorkers: options.runWithRecordWorkers,
          RunDowngradeWithPayloadCache: options.runWithPayloadCache,
          Run(tool, args) {
            options.onRun?.(tool, JSON.parse(args));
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
  await runOperation(dotnet, { file, format, target: options.target, allowLoss: options.allowLoss }, options.enableRecordWorkers);
  const result = messages.at(-1);
  if (response.exitCode !== 0) return result;
  assert.ok(result?.file instanceof File, JSON.stringify(result));
  return slices;
}

test('reads an IFC input across 2 GiB, reuses the last window and handles the file end', async t => {
  const boundary = 2 ** 31;
  const size = boundary + 11;
  const slices = await run(t, 'model.rvt', 'ifc', size, read => {
    assert.deepEqual(read(boundary - 2, 8), Array.from({ length: 8 }, (_, i) => (boundary - 2 + i) % 251));
    assert.deepEqual(read(size - 3, 8), Array.from({ length: 3 }, (_, i) => (size - 3 + i) % 251));
    assert.deepEqual(read(size, 8), []);
  });
  assert.deepEqual(slices, [[boundary - 4 * MiB, boundary], [boundary, size]]);
});

test('Revit IFC with parameters keeps four 4 MiB windows and evicts the least recently used', async t => {
  const slices = await run(t, 'model.rfa', 'ifc-parameters', 24 * MiB, read => {
    for (const start of [0, 4, 8, 12, 0, 16, 4]) read(start * MiB, 1);
  });
  assert.deepEqual(slices, [0, 4, 8, 12, 16, 4].map(start => [start * MiB, (start + 4) * MiB]));
});

test('Navisworks IFC keeps the smaller input window', async t => {
  const slices = await run(t, 'model.nwc', 'ifc', MiB, read => {
    assert.deepEqual(read(0, 1), [0]);
  });
  assert.deepEqual(slices, [[0, 64 * 1024]]);
});

test('Revit HTML uses the larger input window', async t => {
  const slices = await run(t, 'model.rvt', 'html', 8 * MiB, read => {
    assert.deepEqual(read(0, 1), [0]);
  });
  assert.deepEqual(slices, [[0, 4 * MiB]]);
});

test('shows the kernel error when the CLI prints a report path afterward', async t => {
  const error = 'error: The target schema is missing a required class.';
  const diagnostics = `${error}\nReport written to /result/downgrade.json\n`;
  const result = await run(t, 'model.rvt', 'ifc', MiB, undefined, { exitCode: 5, output: '', diagnostics });
  assert.equal(result.error, error);
  assert.equal(result.diagnostics, diagnostics.trim());
});

for (const allowLoss of [undefined, true, 'true']) {
  test(`requires explicit consent for downgrade omissions (${JSON.stringify(allowLoss)})`, async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
    let requested = false;
    await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
      target: 2024,
      allowLoss,
      onRun(tool, args) {
        requested = true;
        assert.equal(tool, 'RvtIO.Cli');
        assert.equal(args[0], 'downgrade');
        assert.equal(args.includes('--allow-loss'), allowLoss === true);
        assert.equal(args[args.indexOf('--report') + 1], '/result/downgrade.json');
      },
    });
    assert.ok(requested);
  });
}

test('uses the serial downgrade when shared browser memory is unavailable', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
  let ran = false;
  await run(t, 'model.rvt', 'downgrade', 96 * MiB, undefined, undefined, {
    target: 2024,
    onRun() { ran = true; },
    enableRecordWorkers: true,
    runWithCompression() { assert.fail('Started shared-memory compression without isolation'); },
    runWithRecordWorkers() { assert.fail('Started record workers without isolation'); },
  });
  assert.ok(ran);
});

test('uses the ordinary downgrade when the browser has no operation scratch directory', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
  let ran = false;
  await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
    target: 2024,
    onRun() { ran = true; },
    runWithPayloadCache() { assert.fail('Started disk caching without an operation scratch directory'); },
  });
  assert.ok(ran);
});
