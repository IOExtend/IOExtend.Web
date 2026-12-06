const idle = 0, pending = 1, complete = 2, failed = 3;
const slotBytes = 132 * 1024;
const headerBytes = 16;
const stride = headerBytes + 2 * slotBytes;
const slotsPerWorker = 2;

function ready(worker, args) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => data === 'ready' ? resolve() : reject(new Error('Unexpected gzip worker response'));
    worker.onerror = event => reject(new Error(event.message));
    worker.postMessage(args);
  });
}

export async function createGzipPool(workerCount) {
  const module = await WebAssembly.compileStreaming(fetch(new URL('./compress-member.wasm', import.meta.url)));
  const capacity = workerCount * slotsPerWorker;
  const shared = new SharedArrayBuffer(capacity * stride);
  const workers = [];
  let submitted = 0, collected = 0, stopped = false;
  const offset = ticket => ((ticket % workerCount) * slotsPerWorker + (Math.floor(ticket / workerCount) % slotsPerWorker)) * stride;

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const worker of workers) worker.terminate();
  }

  function fallback() {
    stop();
    return -1;
  }

  let timer;
  try {
    for (let i = 0; i < workerCount; ++i) workers.push(new Worker(new URL('./compress-worker.js', import.meta.url)));
    await Promise.race([
      Promise.all(workers.map((worker, i) => ready(worker, {
        module, shared, first: i * slotsPerWorker, slotCount: slotsPerWorker, stride, capacity: slotBytes,
      }))),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Gzip worker startup timed out')), 15000); }),
    ]);
  } catch (error) {
    stop();
    throw error;
  } finally { clearTimeout(timer); }

  return {
    capacity,
    stop,
    submit(input) {
      if (stopped) return -1;
      if (input.byteLength > slotBytes || submitted - collected === capacity) return fallback();
      const base = offset(submitted);
      const header = new Int32Array(shared, base, 4);
      if (Atomics.load(header, 0) !== idle) return fallback();
      new Uint8Array(shared, base + headerBytes, input.byteLength).set(input);
      header[1] = input.byteLength;
      header[2] = submitted++;
      Atomics.store(header, 0, pending);
      Atomics.notify(header, 0);
      return header[2];
    },
    collect(ticket, output) {
      if (stopped) return -1;
      if (ticket !== collected) return fallback();
      const base = offset(ticket);
      const header = new Int32Array(shared, base, 4);
      const deadline = performance.now() + 15000;
      for (;;) {
        const state = Atomics.load(header, 0);
        if (state === complete) break;
        const remaining = deadline - performance.now();
        if (state === failed || remaining <= 0) return fallback();
        Atomics.wait(header, 0, state, remaining);
      }
      const size = header[3];
      if (header[2] !== ticket || size < 18 || size > output.byteLength || size > slotBytes) return fallback();
      output.set(new Uint8Array(shared, base + headerBytes + slotBytes, size));
      Atomics.store(header, 0, idle);
      Atomics.notify(header, 0);
      ++collected;
      return size;
    },
  };
}
