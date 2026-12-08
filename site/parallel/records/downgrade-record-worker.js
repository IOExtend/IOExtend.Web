import { dotnet } from './revit-downgrade/_framework/dotnet.js';

let slot;
let runtime;
let runner;

self.onmessage = async ({ data }) => {
  try {
    if ('slot' in data) {
      slot = data.slot;
      const builder = dotnet.withEnvironmentVariable('MONO_GC_PARAMS', 'soft-heap-limit=128m');
      let binary = data.binary;
      if (binary) builder.withResourceLoader(type => type === 'dotnetwasm' && binary
        ? Promise.resolve(new Response(binary, { headers: { 'Content-Type': 'application/wasm' } }))
        : null);
      runtime = await builder.create();
      binary = undefined;
      ({ Runner: runner } = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName));
      self.postMessage({ ready: true });
      return;
    }
    runner.ConfigureRecordWorker(data.source, data.target, data.latest, data.dropped, data.sourceWidth, data.release);
    const { state, input, output } = slot;
    Atomics.store(state, 0, 0);
    Atomics.notify(state, 0);
    for (;;) {
      Atomics.wait(state, 0, 0);
      if (Atomics.load(state, 0) !== 1) throw new Error('Unexpected RVT record worker state.');
      // The coordinator retains the slot until this synchronous call completes.
      const batch = runner.ProcessRecordBatch(input.subarray(0, Atomics.load(state, 1)), Atomics.load(state, 4));
      if (batch.length > output.length) throw new RangeError('RVT record batch exceeds its output buffer.');
      output.set(batch);
      Atomics.store(state, 2, batch.length);
      Atomics.store(state, 3, runtime.localHeapViewU8().byteLength);
      Atomics.store(state, 0, 2);
      Atomics.notify(state, 0);
      Atomics.wait(state, 0, 2);
    }
  } catch (error) {
    if (slot) {
      Atomics.store(slot.state, 0, -1);
      Atomics.notify(slot.state, 0);
    }
    self.postMessage({ error: String(error) });
  }
};
