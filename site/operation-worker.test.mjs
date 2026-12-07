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
  globalThis.self = { postMessage(message) {
    messages.push(message);
    if (message.progress) options.onProgress?.(message.progress);
  } };

  const input = { stream_ops: {} };
  const fs = {
    mkdir(path) { options.onMkdir?.(path); },
    unlink(path) { options.onUnlink?.(path); },
    writeFile() {},
    lookupPath() { return { node: input }; },
    analyzePath() { return { exists: true }; },
    stat() { return { size: 1 }; },
    readFile() { return Uint8Array.of(1); },
    read() { return 1; },
    write() { return 1; },
  };
  const runtime = {
    Module: { FS: fs },
    setModuleImports(_module, imports) { options.onImports?.(imports); },
    localHeapViewU8: options.getHeap,
    getConfig() { return {}; },
    async getAssemblyExports() {
      return {
        Runner: {
          EnableSourceGeometryQueue: options.enableGeometry,
          EnableSourceNameQueue: options.enableNames,
          ReadRevitVersion() { return 2026; },
          RunIfcFromSource: options.onIfcSource && (args => {
            options.onIfcSource(JSON.parse(args));
            return JSON.stringify(response);
          }),
          RunDowngradeWithCompression: options.runWithCompression,
          RunDowngradeWithRecordWorkers: options.runWithRecordWorkers,
          RunDowngradeWithPayloadCache: options.runWithPayloadCache,
          Run(tool, args) {
            options.onRun?.(tool, JSON.parse(args), fs);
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
    withEnvironmentVariable(name, value) {
      options.onEnvironmentVariable?.(name, value);
      return this;
    },
    withModuleConfig() { return this; },
    withResourceLoader() { return this; },
    async create() { return runtime; },
  };
  await runOperation(dotnet, {
    file, format, target: options.target, allowLoss: options.allowLoss,
    scratchDirectory: options.scratchDirectory, sceneFormats: options.sceneFormats,
    sourceGeometryWorkers: options.sourceGeometryWorkers,
  }, options.enableRecordWorkers);
  const result = messages.at(-1);
  if (response.exitCode !== 0 || options.sceneFormats) return result;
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

for (const format of ['ifc', 'ifc-parameters']) {
  test(`Revit ${format} without OPFS uses the source schema`, async t => {
    let calls = 0;
    await run(t, 'model.rvt', format, MiB, undefined, undefined, {
      onRun: () => assert.fail('The worker used the legacy CLI entry point.'),
      onIfcSource(args) {
        calls++;
        assert.match(args[0], /\.rvt$/);
        assert.match(args[1], /\.ifc$/);
        assert.equal(args.includes('--ifc-revit-parameters'), format === 'ifc-parameters');
      },
    });
    assert.equal(calls, 1);
  });
}

for (const format of ['html', 'glb', 'obj']) {
  test(`Revit ${format} uses the larger input window`, async t => {
    const slices = await run(t, 'model.rvt', format, 8 * MiB, read => {
      assert.deepEqual(read(0, 1), [0]);
    });
    assert.deepEqual(slices, [[0, 4 * MiB]]);
  });
}

test('Revit HTML export lends its current heap to the name workers', async t => {
  const previousIsolation = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
  const previousWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: true });
  t.mock.getter(globalThis, 'navigator', () => ({ hardwareConcurrency: 2 }));
  t.after(() => {
    if (previousIsolation) Object.defineProperty(globalThis, 'crossOriginIsolated', previousIsolation);
    else delete globalThis.crossOriginIsolated;
    if (previousWorker) Object.defineProperty(globalThis, 'Worker', previousWorker);
    else delete globalThis.Worker;
  });
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class {
    postMessage(message) {
      if (message.slot) {
        this.slot = message.slot;
        this.onmessage({ data: { ready: true } });
      } else if (message.nameIds) {
        Atomics.store(this.slot.state, 0, 0);
      } else {
        assert.equal(message.scanNames, true);
        this.slot.output[0] = this.slot.input[0];
        Atomics.store(this.slot.state, 1, 4);
        Atomics.store(this.slot.state, 0, 2);
      }
    }
    terminate() {}
  } });

  let heap = Uint8Array.of(0, 41);
  let imports;
  let capacity;
  await run(t, 'model.rvt', 'html', MiB, undefined, undefined, {
    scratchDirectory: {},
    sourceGeometryWorkers: 4,
    enableGeometry() {},
    enableNames(count) { capacity = count; },
    getHeap: () => heap,
    onImports(value) { imports = value; },
    onRun() {
      assert.equal(capacity, 1);
      heap = Uint8Array.of(0, 42);
      assert.ok(imports.nameConfigure(Uint8Array.of(1, 0, 0, 0), true));
      const ticket = imports.nameSubmit(1, 1);
      assert.deepEqual(imports.nameCollect(ticket), Uint8Array.of(42, 0, 0, 0));
      imports.nameStop();
    },
  });
});

for (const [format, withScratch, parameters] of [
  ['html', true, 'soft-heap-limit=512m,nursery-size=16m'],
  ['glb', true, 'soft-heap-limit=512m,nursery-size=16m'],
  ['obj', true, 'soft-heap-limit=512m,nursery-size=16m'],
  ['html', false, 'soft-heap-limit=512m'],
  ['ifc', true, 'soft-heap-limit=512m,nursery-size=32m'],
  ['ifc-parameters', true, 'soft-heap-limit=512m,nursery-size=32m'],
]) {
  test(`Revit ${format} configures the runtime with scratch storage ${withScratch}`, async t => {
    const configuration = [];
    await run(t, 'model.rvt', format, MiB, undefined, undefined, {
      scratchDirectory: withScratch ? {} : undefined,
      onEnvironmentVariable: (name, value) => configuration.push([name, value]),
    });
    const expected = [['MONO_GC_PARAMS', parameters]];
    if (withScratch) expected.push(['RVTIO_COMPACT_FACE_ARCHIVE', '1']);
    assert.deepEqual(configuration, expected);
  });
}

test('shows the kernel error when the CLI prints a report path afterward', async t => {
  const error = 'error: The target schema is missing a required class.';
  const diagnostics = `${error}\nReport written to /result/downgrade.json\n`;
  const result = await run(t, 'model.rvt', 'ifc', MiB, undefined, { exitCode: 5, output: '', diagnostics });
  assert.equal(result.error, error);
  assert.equal(result.diagnostics, diagnostics.trim());
});

test('an older export runtime requests separate Revit exports', async t => {
  const result = await run(t, 'model.rvt', 'glb', MiB, undefined, undefined, {
    sceneFormats: ['glb', 'html'],
    scratchDirectory: {},
    onRun: () => assert.fail('The worker must let the caller retry separately'),
  });
  assert.deepEqual(result, { separate: true });
});

for (const sceneFormats of [['glb', 'glb'], ['glb', 'ifc']]) {
  test(`rejects an invalid Revit scene group ${sceneFormats.join(', ')}`, async t => {
    const result = await run(t, 'model.rvt', 'glb', MiB, undefined, undefined, { sceneFormats });
    assert.equal(result.localized?.key, 'invalidOperation');
  });
}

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

test('reports downgrade verification when the kernel reads the temporary RVT', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
  const phases = [];
  await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
    target: 2024,
    onProgress: ({ phase }) => phases.push(phase),
    onRun(_tool, _args, fs) {
      const temporary = '/result/.model.rvt.abcdef0123456789abcdef0123456789.tmp';
      fs.write({ path: temporary, isWrite: true });
      fs.read({ path: temporary, isWrite: true });
      fs.read({ path: '/result/downgrade.json', isWrite: false });
      assert.equal(phases.at(-1), 'write');
      fs.read({ path: temporary, isWrite: false });
      assert.equal(phases.at(-1), 'verify');
      fs.write({ path: '/result/downgrade.json.abcdef0123456789abcdef0123456789.tmp', isWrite: true });
      assert.equal(phases.at(-1), 'verify');
    },
  });
});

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

test('routes an available downgrade payload cache through its own scratch entry point', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
  const previousHandle = Object.getOwnPropertyDescriptor(globalThis, 'FileSystemFileHandle');
  t.after(() => {
    if (previousHandle) Object.defineProperty(globalThis, 'FileSystemFileHandle', previousHandle);
    else delete globalThis.FileSystemFileHandle;
  });
  let closed = 0;
  class ScratchFile {
    async createSyncAccessHandle() {
      return { close() { closed++; } };
    }
  }
  Object.defineProperty(globalThis, 'FileSystemFileHandle', { configurable: true, value: ScratchFile });
  const events = [];
  await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
    target: 2024,
    scratchDirectory: { getFileHandle: async () => new ScratchFile() },
    onMkdir: path => { if (path === '/scratch') events.push(path); },
    onUnlink: path => events.push(path),
    onRun: () => assert.fail('The ordinary CLI bypassed the downgrade cache.'),
    runWithPayloadCache(argumentsJson) {
      assert.equal(JSON.parse(argumentsJson)[0], 'downgrade');
      events.push('downgrade');
      return JSON.stringify({ exitCode: 0, output: '', diagnostics: '' });
    },
  });
  assert.deepEqual(events, ['/scratch', 'downgrade', '/scratch/downgrade-payloads']);
  assert.equal(closed, 25);
});
