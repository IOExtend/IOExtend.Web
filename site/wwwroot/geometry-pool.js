const inputLimit = 1024 * 1024;
const outputLimit = 16 * 1024 * 1024 + 16;
const timeout = 30_000;

export async function createGeometryPool(capacity, binary, loader) {
  const slots = [];
  let stopped = false;
  let submitted = 0;
  let completed = 0;
  let failures = 0;
  let waitMs = 0;
  let workerWasmBytes = [];

  function stop() {
    if (stopped) return;
    stopped = true;
    workerWasmBytes = slots.map(({ state }) => Atomics.load(state, 2) >>> 0);
    for (const { worker } of slots) worker.terminate();
    slots.length = 0;
  }

  try {
    for (let index = 0; index < capacity; index++) {
      const slot = {
        state: new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)),
        input: new Uint8Array(new SharedArrayBuffer(inputLimit)),
        output: new Uint8Array(new SharedArrayBuffer(outputLimit)),
      };
      const worker = new Worker(new URL('./geometry-decoder.js', import.meta.url), { type: 'module' });
      const ready = new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (data.ready) resolve();
          else reject(new Error(data.error));
        };
        worker.onerror = () => {
          Atomics.store(slot.state, 0, -1);
          Atomics.notify(slot.state, 0);
          reject(new Error('Could not start the Revit geometry worker.'));
        };
      });
      slots.push({ ...slot, worker, ready });
      worker.postMessage({ slot, binary, loader });
    }
    let timer;
    try {
      await Promise.race([Promise.all(slots.map(slot => slot.ready)), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Revit geometry worker startup timed out.')), timeout);
      })]);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    stop();
    throw error;
  }

  function fail() {
    failures++;
    stop();
  }

  return {
    configure(schema, includeDetailLevels) {
      if (stopped) return false;
      try {
        for (const { state, worker } of slots) {
          Atomics.store(state, 0, 3);
          worker.postMessage({ schema, includeDetailLevels });
        }
      } catch {
        fail();
        return false;
      }
      for (const { state } of slots) {
        Atomics.wait(state, 0, 3, timeout);
        if (Atomics.load(state, 0) !== 0) {
          fail();
          return false;
        }
      }
      return true;
    },
    submit(bytes) {
      if (stopped) return -1;
      const ticket = slots.findIndex(({ state }) => Atomics.load(state, 0) === 0);
      if (ticket < 0 || bytes.length > inputLimit) {
        fail();
        return -1;
      }
      const { state, input, worker } = slots[ticket];
      input.set(bytes);
      Atomics.store(state, 1, bytes.length);
      Atomics.store(state, 0, 1);
      try { worker.postMessage({ decode: true }); }
      catch {
        fail();
        return -1;
      }
      submitted++;
      return ticket;
    },
    collect(ticket) {
      if (stopped) return new Uint8Array(0);
      const { state, output } = slots[ticket];
      const started = performance.now();
      Atomics.wait(state, 0, 1, timeout);
      waitMs += performance.now() - started;
      const size = Atomics.load(state, 1);
      if (Atomics.load(state, 0) !== 2 || size < 16 || size > output.length) {
        fail();
        return new Uint8Array(0);
      }
      // The slot is reused as soon as this call returns.
      const reply = output.slice(0, size);
      Atomics.store(state, 0, 0);
      completed++;
      return reply;
    },
    stats() {
      return { capacity, submitted, completed, failures, waitMs, workerWasmBytes };
    },
    stop,
  };
}

export function createGeometryBridge(builder, capacity, loader) {
  let binary;
  let pool;
  let heapBytes;
  builder.withResourceLoader((type, name, url, integrity) => {
    if (type !== 'dotnetwasm') return null;
    const response = fetch(url, { integrity });
    binary = response.then(result => result.clone().blob()).catch(() => null);
    return response;
  });

  function close(mainWasmBytesAtStop) {
    const active = pool;
    if (!active) return;
    pool = undefined;
    active.stop();
    console.debug('IOExtend geometry pool ' + JSON.stringify({
      ...active.stats(), mainWasmBytesAtStop,
    }));
  }

  return {
    imports: {
      geometryConfigure: (schema, includeDetailLevels) => pool?.configure(schema, includeDetailLevels) ?? false,
      geometrySubmit: bytes => pool?.submit(bytes) ?? -1,
      geometryCollect: ticket => pool?.collect(ticket) ?? new Uint8Array(0),
      geometryStop: () => close(heapBytes?.()),
    },
    async start(coordinator, getHeapBytes) {
      if (typeof coordinator.EnableSourceGeometryQueue !== 'function') return;
      heapBytes = getHeapBytes;
      try {
        pool = await createGeometryPool(capacity, await binary, loader);
        coordinator.EnableSourceGeometryQueue(capacity);
      } catch (error) {
        close();
        console.warn('Could not start the Revit geometry worker pool.', error);
      }
    },
    close: () => close(),
  };
}
