let slot;
let runtime;
let runner;

// The entry points import dotnet.js statically because .NET 10 startup can stall after a dynamic import in a worker.
export function startGeometryDecoder(dotnet) {
  let pending;
  self.onmessage = ({ data }) => {
    if (data.deferred) {
      pending = data;
      self.postMessage({ prepared: true });
      return;
    }
    if (data.initialize) {
      data = pending;
      pending = undefined;
    }
    return handleMessage(dotnet, data);
  };
}

async function handleMessage(dotnet, data) {
  try {
    if (data.slot) {
      slot = data.slot;
      const builder = dotnet.withEnvironmentVariable('MONO_GC_PARAMS', 'soft-heap-limit=128m');
      if (data.binary) builder.withResourceLoader(type => type === 'dotnetwasm'
        ? Promise.resolve(new Response(data.binary, { headers: { 'Content-Type': 'application/wasm' } }))
        : null);
      runtime = await builder.create();
      const exports = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
      runner = exports.Program ?? exports.Runner;
      if (data.deferred) {
        // Configuration may be waiting synchronously in the reader's WASM call.
        Atomics.store(slot.state, 0, 0);
        Atomics.notify(slot.state, 0);
      } else self.postMessage({ ready: true });
      return;
    }
    const { state, input, output } = slot;
    if ('schema' in data) {
      runner.ConfigureSourceGeometryWorker(data.schema, data.includeDetailLevels);
      Atomics.store(state, 0, 0);
    } else if ('nameIds' in data) {
      runner.ConfigureSourceNameWorker(data.nameIds, data.namesAndCaptionsOnly);
      Atomics.store(state, 0, 0);
    } else if (data.scanNames) {
      const names = runner.ScanSourceNames(input.subarray(0, Atomics.load(state, 1)));
      if (names.length > output.length) throw new RangeError('Revit name reply exceeded its slot.');
      output.set(names);
      Atomics.store(state, 1, names.length);
      Atomics.store(state, 2, runtime.localHeapViewU8().byteLength);
      Atomics.store(state, 0, 2);
    } else {
      const body = runner.DecodeSourceGeometryPacket(input.subarray(0, Atomics.load(state, 1)));
      if (body.length > output.length - 16) throw new RangeError('Revit geometry reply exceeded its slot.');
      // The existing reader expects four length-prefixed shards. Only the first is occupied.
      new DataView(output.buffer).setInt32(0, body.length, true);
      output.set(body, 4);
      output.fill(0, 4 + body.length, 16 + body.length);
      Atomics.store(state, 1, 16 + body.length);
      Atomics.store(state, 2, runtime.localHeapViewU8().byteLength);
      Atomics.store(state, 0, 2);
    }
    Atomics.notify(state, 0);
  } catch (error) {
    if (slot) {
      Atomics.store(slot.state, 0, -1);
      Atomics.notify(slot.state, 0);
    }
    self.postMessage({ error: String(error) });
  }
}
