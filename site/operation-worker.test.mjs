import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { eligibleRecordWorkerCount, garbageCollectorParams, runOperation } from './wwwroot/operation-worker.js';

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
  assert.equal(eligibleRecordWorkerCount(true, 128 * MiB), 8);
  assert.equal(eligibleRecordWorkerCount(true, 128 * MiB - 1), 4);
  assert.equal(eligibleRecordWorkerCount(true, 64 * MiB - 1), 0);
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
  const profileInput = { stream_ops: {} };
  const fs = {
    mkdir(path) { options.onMkdir?.(path); },
    unlink(path) { options.onUnlink?.(path); },
    writeFile() {},
    lookupPath(path) { return { node: path.startsWith('/target-profile/') ? profileInput : input }; },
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
          EnableBrowserPartitionInflate: options.enableInflate,
          RunRevitSceneWithDirectScratch: options.runWithScratch,
          RunIfcWithScratch: options.runWithScratch,
          EnableSourceGeometryQueue: options.enableGeometry,
          EnableSourceNameQueue: options.enableNames,
          ReadRevitVersion(path) {
            if (!path.startsWith('/target-profile/')) return 2026;
            const metadata = new Uint8Array(1);
            assert.equal(profileInput.stream_ops.read(null, metadata, 0, 1, 0), 1);
            if (!metadata[0]) throw new Error('Invalid profile metadata.');
            return 2000 + metadata[0];
          },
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
    file, format, target: options.target, targetProfile: options.targetProfile, allowLoss: options.allowLoss,
    scratchDirectory: options.scratchDirectory, sceneFormats: options.sceneFormats,
    sourceGeometryWorkers: options.sourceGeometryWorkers, garbageCollector: options.garbageCollector, relaxedGc: options.relaxedGc,
  }, options.enableRecordWorkers);
  const result = messages.at(-1);
  if (response.exitCode !== 0 || options.sceneFormats || options.expectFailure || format === 'revit-version') return result;
  assert.ok(result?.file instanceof File, JSON.stringify(result));
  return slices;
}

for (const [format, ready, isolated, failRead] of [
  ['html', true, true, false],
  ['ifc', true, true, true],
  ['obj', false, true, false],
  ['glb', true, false, false],
]) {
  test(`partition workers for ${format} respect isolation, startup and cleanup`, async t => {
    let started = 0, terminated = 0, enabled = false, ran = false, imports;
    class PartitionWorker {
      postMessage(message) {
        assert.equal(message, 'ready-check');
        started++;
        this.onmessage({ data: { ready } });
      }
      terminate() { terminated++; }
    }
    class ScratchFile {
      async createSyncAccessHandle() { return { close() {} }; }
    }
    for (const [name, value] of Object.entries({
      crossOriginIsolated: isolated, Worker: PartitionWorker, FileSystemFileHandle: ScratchFile,
    })) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
      Object.defineProperty(globalThis, name, { configurable: true, value });
    }
    t.mock.getter(globalThis, 'navigator', () => ({ hardwareConcurrency: 8 }));
    const hook = registerHooks({
      resolve(specifier, context, next) {
        return next(specifier === './partition-inflate.js'
          ? new URL('./parallel/partition-inflate.js', import.meta.url).href : specifier, context);
      },
    });
    t.after(() => hook.deregister());

    const result = await run(t, 'model.RVT', format, MiB, undefined, undefined, {
      scratchDirectory: { getFileHandle: async () => new ScratchFile() },
      getHeap: () => new Uint8Array(1),
      onImports(value) { imports = value; },
      enableInflate() { enabled = true; },
      expectFailure: failRead,
      runWithScratch() {
        ran = true;
        if (enabled) {
          assert.equal(typeof imports.inflatePartitionMembers, 'function');
          assert.equal(typeof imports.copyInflatedPacket, 'function');
        }
        if (failRead) throw new Error('Read failed');
        imports.reportProgress('class-schema');
        if (enabled) {
          assert.equal(imports.inflatePartitionMembers({ length: 0 }), 0);
          assert.equal(imports.copyInflatedPacket(new Uint8Array()), false);
        }
        assert.equal(terminated, started);
        return JSON.stringify({ exitCode: 0, output: '', diagnostics: '' });
      },
    });
    if (failRead) assert.equal(result.error, 'Read failed');
    assert.ok(ran);
    assert.equal(started, isolated ? 4 : 0);
    assert.equal(enabled, ready && isolated);
    assert.equal(terminated, started);
  });
}

test('reads an IFC input across 2 GiB, reuses the last window and handles the file end', async t => {
  const boundary = 2 ** 31;
  const size = boundary + 11;
  const slices = await run(t, 'model.rvt', 'ifc', size, read => {
    assert.deepEqual(read(boundary - 2, 8), Array.from({ length: 8 }, (_, i) => (boundary - 2 + i) % 251));
    assert.deepEqual(read(size - 3, 8), Array.from({ length: 3 }, (_, i) => (size - 3 + i) % 251));
    assert.deepEqual(read(size, 8), []);
  });
  assert.deepEqual(slices, [[boundary - 64 * 1024, boundary], [boundary, size]]);
});

test('Revit IFC evicts the least recently used window and reloads just one page after a seek', async t => {
  const slices = await run(t, 'model.rfa', 'ifc-parameters', 24 * MiB, read => {
    for (const start of [0, 4, 8, 12, 0, 16, 4]) read(start * MiB, 1);
  });
  const sequential = [0, 4, 8, 12, 16].map(start => [start * MiB, (start + 4) * MiB]);
  assert.deepEqual(slices, [...sequential, [4 * MiB, 4 * MiB + 64 * 1024]]);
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

for (const format of ['html', 'ifc', 'ifc-parameters']) {
  test(`Revit ${format} export lends its current heap to the name workers`, t => exerciseGeometryPool(t, format));
}

test('Revit IFC export continues locally if the geometry worker cannot start', t =>
  exerciseGeometryPool(t, 'ifc', true));

async function exerciseGeometryPool(t, format, failStartup = false) {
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
        if (failStartup) return this.onerror();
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
  let geometryCapacity;
  const warnings = failStartup && t.mock.method(console, 'warn', () => {});
  await run(t, 'model.rvt', format, MiB, undefined, undefined, {
    scratchDirectory: {},
    sourceGeometryWorkers: 4,
    enableGeometry(count) { geometryCapacity = count; },
    enableNames(count) { capacity = count; },
    getHeap: () => heap,
    onImports(value) { imports = value; },
    onRun() {
      if (failStartup) {
        assert.equal(geometryCapacity, undefined);
        assert.equal(capacity, undefined);
        assert.match(warnings.mock.calls[0].arguments[0], /geometry worker pool/);
        return;
      }
      assert.equal(geometryCapacity, 1);
      assert.equal(capacity, 1);
      heap = Uint8Array.of(0, 42);
      assert.ok(imports.nameConfigure(Uint8Array.of(1, 0, 0, 0), true));
      const ticket = imports.nameSubmit(1, 1);
      assert.deepEqual(imports.nameCollect(ticket), Uint8Array.of(42, 0, 0, 0));
      imports.nameStop();
    },
  });
}

for (const [format, withScratch, parameters] of [
  ['html', true, 'soft-heap-limit=512m,nursery-size=32m'],
  ['glb', true, 'soft-heap-limit=512m,nursery-size=32m'],
  ['obj', true, 'soft-heap-limit=512m,nursery-size=32m'],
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

test('page options override the garbage collector settings within limits', t => {
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  assert.equal(garbageCollectorParams(32, 0, { heapLimit: '1536' }), 'soft-heap-limit=1536m,nursery-size=32m');
  assert.equal(garbageCollectorParams(32, 0, { heapLimit: 'none' }), 'nursery-size=32m');
  assert.equal(garbageCollectorParams(0, 0, { heapLimit: 'none' }), '');
  assert.equal(garbageCollectorParams(0, 2, { nursery: '64' }), 'soft-heap-limit=384m,nursery-size=64m');
  assert.equal(garbageCollectorParams(16, 0, { heapLimit: '1024', nursery: '128' }), 'soft-heap-limit=1024m,nursery-size=128m');
  assert.deepEqual(warnings, []);
  for (const options of [{ heapLimit: '64' }, { heapLimit: '4096' }, { heapLimit: '1.5g' }, { nursery: '48' }, { nursery: '512' }, { nursery: '' }])
    assert.equal(garbageCollectorParams(32, 0, options), 'soft-heap-limit=512m,nursery-size=32m');
  assert.equal(warnings.length, 6);
});

test('Revit IFC passes the page garbage collector settings to the runtime', async t => {
  t.mock.method(console, 'info', () => {});
  const configuration = [];
  await run(t, 'model.rvt', 'ifc', MiB, undefined, undefined, {
    scratchDirectory: {},
    garbageCollector: { heapLimit: 'none', nursery: '64' },
    onEnvironmentVariable: (name, value) => configuration.push([name, value]),
  });
  assert.deepEqual(configuration, [['MONO_GC_PARAMS', 'nursery-size=64m'], ['RVTIO_COMPACT_FACE_ARCHIVE', '1']]);
});

for (const { name, file, format, scratchDirectory, garbageCollector, logs: expectedLogs, environment: expectedEnvironment } of [
  {
    name: 'version probe', file: 'model.rvt', format: 'revit-version', scratchDirectory: {},
    garbageCollector: { heapLimit: 'none', nursery: '64' },
    logs: [], environment: [],
  },
  {
    name: 'Navisworks export', file: 'model.nwc', format: 'ifc', scratchDirectory: {},
    garbageCollector: { heapLimit: 'none', nursery: '64' },
    logs: [], environment: [],
  },
  {
    name: 'Revit operation with an empty setting', file: 'model.rvt', format: 'html',
    garbageCollector: { heapLimit: 'none' },
    logs: ['MONO_GC_PARAMS='], environment: [],
  },
  {
    name: 'Revit operation', file: 'model.rvt', format: 'ifc', scratchDirectory: {},
    garbageCollector: { heapLimit: 'none', nursery: '64' },
    logs: ['MONO_GC_PARAMS=nursery-size=64m'],
    environment: [['MONO_GC_PARAMS', 'nursery-size=64m'], ['RVTIO_COMPACT_FACE_ARCHIVE', '1']],
  },
]) {
  test(`logs the garbage collector settings for a ${name}`, async t => {
    const logs = [];
    const configuration = [];
    t.mock.method(console, 'info', (...args) => logs.push(args.join(' ')));
    await run(t, file, format, MiB, undefined, undefined, {
      scratchDirectory,
      garbageCollector,
      onEnvironmentVariable: (envName, value) => configuration.push([envName, value]),
    });
    assert.deepEqual(logs, expectedLogs);
    assert.deepEqual(configuration, expectedEnvironment);
  });
}

for (const [format, relaxedGc, withScratch, parameters] of [
  ['html', true, true, 'soft-heap-limit=2048m,nursery-size=64m'],
  ['glb', true, true, 'soft-heap-limit=2048m,nursery-size=64m'],
  ['obj', true, true, 'soft-heap-limit=2048m,nursery-size=64m'],
  ['html', false, true, 'soft-heap-limit=512m,nursery-size=32m'],
  ['html', undefined, true, 'soft-heap-limit=512m,nursery-size=32m'],
  ['html', true, false, 'soft-heap-limit=512m'],
  ['ifc', true, true, 'soft-heap-limit=512m,nursery-size=32m'],
]) {
  test(`Revit ${format} with relaxed collector ${relaxedGc} and scratch storage ${withScratch} uses ${parameters}`, async t => {
    const configuration = [];
    await run(t, 'model.rvt', format, MiB, undefined, undefined, {
      relaxedGc,
      scratchDirectory: withScratch ? {} : undefined,
      onEnvironmentVariable: (name, value) => configuration.push([name, value]),
    });
    assert.deepEqual(configuration[0], ['MONO_GC_PARAMS', parameters]);
  });
}

test('a Revit scene export with a small element table stays on the relaxed collector', async t => {
  let imports;
  const result = await run(t, 'model.rvt', 'html', MiB, undefined, undefined, {
    relaxedGc: true,
    scratchDirectory: {},
    onImports(value) { imports = value; },
    onRun: () => imports.reportElementTable(152_655),
  });
  assert.ok(Array.isArray(result));
});

for (const failure of ['throws', 'returns']) {
  test(`a Revit scene export with a large element table asks the caller for the strict collector when the kernel ${failure}`, async t => {
    let imports;
    const result = await run(t, 'model.rvt', 'html', MiB, undefined,
      failure === 'returns' ? { exitCode: 1, output: '', diagnostics: '', error: 'stopped' } : undefined, {
        relaxedGc: true,
        scratchDirectory: {},
        expectFailure: true,
        onImports(value) { imports = value; },
        onRun() {
          try { imports.reportElementTable(442_744); }
          catch (error) { if (failure === 'throws') throw error; }
        },
      });
    assert.deepEqual(result, { restartStrict: true });
  });
}

test('the strict collector ignores the element table', async t => {
  let imports;
  const result = await run(t, 'model.rvt', 'html', MiB, undefined, undefined, {
    relaxedGc: false,
    scratchDirectory: {},
    onImports(value) { imports = value; },
    onRun: () => imports.reportElementTable(10_000_000),
  });
  assert.ok(Array.isArray(result));
});

for (const [relaxedGc, expected] of [
  [true, { restartStrict: true }],
  [false, { error: 'Arg_OutOfMemoryException', localized: undefined, diagnostics: '' }],
]) {
  test(`a Revit scene export that runs out of memory with relaxed collector ${relaxedGc}`, async t => {
    const result = await run(t, 'model.rvt', 'html', MiB, undefined,
      { exitCode: 1, output: '', diagnostics: '', error: 'Arg_OutOfMemoryException' }, {
        relaxedGc,
        scratchDirectory: {},
      });
    assert.deepEqual(result, expected);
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

test('reads the selected local target profile without fetching or buffering the whole file', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Fetched a built-in profile.'));
  const reads = [];
  const profile = {
    name: 'template.rvt', size: 80 * MiB,
    slice(start, end) {
      reads.push([start, end]);
      return { start: 24, end: 24 + end - start };
    },
  };
  let ran = false;
  await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
    target: 2024,
    targetProfile: profile,
    onRun(tool, args) {
      ran = true;
      assert.equal(args[args.indexOf('--target-profile') + 1], '/target-profile/template.rvt');
      assert.equal(args.includes('--allow-loss'), false);
    },
  });
  assert.ok(ran);
  assert.deepEqual(reads, [[0, 64 * 1024]]);
});

for (const [name, bytes] of [
  ['other-year.rvt', [25]], ['damaged.rvt', [0]], ['empty.rvt', []], ['family.rfa', [24]],
]) {
  test(`refuses invalid target profile ${name}`, async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('Fell back to the built-in profile.'));
    const result = await run(t, 'model.rvt', 'downgrade', MiB, undefined, undefined, {
      target: 2024,
      targetProfile: {
        name, size: bytes.length,
        slice() { return { start: bytes[0], end: bytes[0] + 1 }; },
      },
      onRun() { assert.fail('Started downgrade with an invalid profile.'); },
      expectFailure: true,
    });
    assert.deepEqual(result.localized, { key: 'invalidTargetProfile', values: { year: 2024 } });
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

test('uses the record pool when the optional downgrade cache is also published', async t => {
  class RecordWorker {
    postMessage() { queueMicrotask(() => this.onmessage({ data: { ready: true } })); }
    terminate() {}
  }
  class ScratchFile {
    async createSyncAccessHandle() { return { close() {} }; }
  }
  for (const [name, value] of Object.entries({
    crossOriginIsolated: true, Worker: RecordWorker, FileSystemFileHandle: ScratchFile,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  t.mock.getter(globalThis, 'navigator', () => ({ hardwareConcurrency: 4, deviceMemory: 4 }));
  t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(1)));
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier === './downgrade-record-pool.js'
        ? new URL('./parallel/records/downgrade-record-pool.js', import.meta.url).href : specifier, context);
    },
  });
  t.after(() => hook.deregister());
  let ran = false;
  await run(t, 'model.rvt', 'downgrade', 96 * MiB, undefined, undefined, {
    target: 2024,
    enableRecordWorkers: true,
    scratchDirectory: { getFileHandle: async () => new ScratchFile() },
    onRun() { assert.fail('Expected the record pool entry point'); },
    runWithPayloadCache() { assert.fail('The optional payload cache replaced the record pool'); },
    runWithRecordWorkers(args, capacity) {
      assert.equal(JSON.parse(args)[0], 'downgrade');
      assert.equal(capacity, 2);
      ran = true;
      return JSON.stringify({ exitCode: 0, output: '', diagnostics: '' });
    },
  });
  assert.ok(ran);
});
