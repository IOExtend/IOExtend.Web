const inputLimit = 2 * 1024 * 1024;
const outputLimit = 4 * 1024 * 1024;
const timeout = 30_000;
const rewrite = 0;
const setDropped = 3;

export async function createRecordPool(capacity, binary) {
  const slots = [];
  let configured = 0;
  let submitted = 0;
  let completed = 0;
  let failed = 0;
  let inputBytes = 0;
  let inspectionBatches = 0;
  let inspectionBytes = 0;

  function stop() {
    for (const slot of slots) slot.worker.terminate();
  }

  try {
    for (let i = 0; i < capacity; i++) {
      const shared = {
        state: new Int32Array(new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT)),
        input: new Uint8Array(new SharedArrayBuffer(inputLimit)),
        output: new Uint8Array(new SharedArrayBuffer(outputLimit)),
      };
      const worker = new Worker(new URL('./downgrade-record-worker.js', import.meta.url), { type: 'module' });
      const ready = new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => data.ready ? resolve() : reject(new Error(data.error));
        worker.onerror = () => {
          Atomics.store(shared.state, 0, -1);
          Atomics.notify(shared.state, 0);
          reject(new Error('Could not load the RVT record worker.'));
        };
      });
      slots.push({ ...shared, worker, ready });
      worker.postMessage({ slot: shared, binary });
    }
    let timer;
    try {
      await Promise.race([Promise.all(slots.map(slot => slot.ready)), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('RVT record worker startup timed out.')), timeout);
      })]);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    stop();
    throw error;
  }

  function send({ state, input }, bytes, mode) {
    input.set(bytes);
    Atomics.store(state, 1, bytes.length);
    Atomics.store(state, 4, mode);
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
  }

  function release(state) {
    Atomics.store(state, 0, 0);
    Atomics.notify(state, 0);
  }

  return {
    capacity,
    configure(schemas) {
      for (const slot of slots) {
        Atomics.store(slot.state, 0, 3);
        slot.worker.postMessage(schemas);
      }
      for (const { state } of slots) {
        Atomics.wait(state, 0, 3, timeout);
        if (Atomics.load(state, 0) !== 0) {
          failed++;
          return false;
        }
        configured++;
      }
      return true;
    },
    setDropped(bytes) {
      if (bytes.length > inputLimit || slots.some(({ state }) => Atomics.load(state, 0) !== 0)) {
        failed++;
        return false;
      }
      for (const slot of slots) send(slot, bytes, setDropped);
      for (const { state } of slots) {
        Atomics.wait(state, 0, 1, timeout);
        if (Atomics.load(state, 0) !== 2 || Atomics.load(state, 2) !== 0) {
          failed++;
          return false;
        }
        release(state);
      }
      return true;
    },
    submit(bytes, mode) {
      const ticket = slots.findIndex(({ state }) => Atomics.load(state, 0) === 0);
      if (ticket < 0 || bytes.length > inputLimit) {
        failed++;
        return -1;
      }
      send(slots[ticket], bytes, mode);
      submitted++;
      inputBytes += bytes.length;
      if (mode !== rewrite) {
        inspectionBatches++;
        inspectionBytes += bytes.length;
      }
      return ticket;
    },
    collect(ticket, destination) {
      const { state, output } = slots[ticket];
      Atomics.wait(state, 0, 1, timeout);
      if (Atomics.load(state, 0) !== 2) {
        failed++;
        return -1;
      }
      const size = Atomics.load(state, 2);
      if (size > 0 && size <= destination.length && size <= output.length) {
        destination.set(output.subarray(0, size));
        completed++;
      } else failed++;
      release(state);
      return size;
    },
    stats() {
      return { configured, submitted, completed, failed, inputBytes, inspectionBatches, inspectionBytes,
        workerWasmBytes: slots.map(({ state }) => Atomics.load(state, 3) >>> 0) };
    },
    stop,
  };
}
