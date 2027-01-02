import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Runs reader.js with a .NET runtime made of stubs, as far as the call the NativeAOT runtime makes at its first failed
// allocation.
const stubs = {
  './_framework/dotnet.js': `export const dotnet = { withEnvironmentVariable() {}, create: () => globalThis.createRuntime() };`,
  './reader-profile.js': `export const nativeAot = true, threaded = false;`,
};
registerHooks({
  resolve(specifier, context, next) {
    return Object.hasOwn(stubs, specifier)
      ? { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
      : next(specifier, context);
  },
});
for (const [name, value] of Object.entries({
  self: {},
  crossOriginIsolated: false,
  FileReaderSync: class {},
  FileSystemFileHandle: class { createSyncAccessHandle() {} },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
// Without resizable buffers reader.js keeps no scratch data in memory, and each write reaches the file handle.
ArrayBuffer.prototype.resize = undefined;
await import('./wwwroot/reader.js');

// Reads a model, writes to its scratch storage and fails an allocation. Returns what the page hears of that failure.
async function failedAllocation({ relaxedGc, storageFull, readTriangles = false }) {
  const messages = [];
  let storageAvailable = !storageFull;
  const handle = {
    write(bytes) {
      if (!storageAvailable) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return bytes.byteLength;
    },
    close() {},
  };
  let imports;
  let reported;
  async function OpenPagedModel() {
    if (readTriangles) {
      // Fill the archive cache with dirty pages, leaving page zero uncached so reading it must flush a page.
      for (let page = 1; page <= 128; page++)
        assert.equal(imports.triangleTransfer(page * 64 * 1024, 0, 8, true), 8);
      assert.throws(() => imports.triangleTransfer(0, 0, 8, false), { name: 'QuotaExceededError' });
    } else {
      const write = () => imports.scratchTransfer(0, 0, 8, true);
      if (storageFull) assert.throws(write, { name: 'QuotaExceededError' });
      else write();
    }
    const before = messages.length;
    globalThis.IOEXTEND_OUT_OF_MEMORY();
    reported = messages.slice(before);
    // Let cleanup flush the remaining dirty pages.
    storageAvailable = true;
    // The page stops the worker at this point. The stub ends the read instead.
    throw new Error('stopped');
  }
  globalThis.createRuntime = async () => ({
    getAssemblyExports: async () => ({ Program: { OpenPagedModel } }),
    getConfig: () => ({}),
    localHeapViewU8: () => new Uint8Array(8),
    setModuleImports: (_, value) => { imports = value; },
  });
  self.postMessage = message => messages.push(message);
  await self.onmessage({ data: {
    file: { name: 'model.rvt', size: 1024 },
    relaxedGc,
    scratchDirectory: { getFileHandle: async () => ({ createSyncAccessHandle: async () => handle }) },
  } });
  return reported;
}

test('a full storage is reported in place of the memory it leads to, without a strict restart', async t => {
  t.mock.method(console, 'debug', () => {});
  assert.deepEqual(await failedAllocation({ relaxedGc: true, storageFull: true }),
    [{ localized: { key: 'view.storage' } }]);
});

test('a triangle read that runs out of storage during eviction does not trigger a strict restart', async t => {
  t.mock.method(console, 'debug', () => {});
  assert.deepEqual(await failedAllocation({ relaxedGc: true, storageFull: true, readTriangles: true }),
    [{ localized: { key: 'view.storage' } }]);
});

for (const [profile, relaxedGc] of [['relaxed', true], ['strict', false]]) {
  test(`a full memory with the ${profile} profile asks for a strict restart: ${relaxedGc}`, async t => {
    t.mock.method(console, 'debug', () => {});
    assert.deepEqual(await failedAllocation({ relaxedGc, storageFull: false }),
      [{ localized: { key: 'view.memory' }, restartStrict: relaxedGc }]);
  });
}
