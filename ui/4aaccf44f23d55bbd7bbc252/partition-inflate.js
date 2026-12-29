const inflateBudget = 32 * 1024 * 1024;

export function planPartitionInflation(input) {
  if (input.length < 4 || input.length > inflateBudget) throw new Error('Invalid partition gzip packet.');
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const count = view.getUint32(0, true);
  if (count < 2 || count > 128 || 4 + 4 * count > input.length) throw new Error('Invalid gzip member count.');
  const jobs = [];
  let start = 4 + 4 * count,
    outputStart = 0;
  for (let i = 0; i < count; i++) {
    const length = view.getUint32(4 + 4 * i, true);
    const end = start + length;
    if (length < 18 || end > input.length) throw new Error('Invalid gzip member bounds.');
    const outputEnd = outputStart + view.getUint32(end - 4, true);
    if (outputEnd > inflateBudget) throw new Error('Partition gzip output exceeds the batch budget.');
    jobs.push({ start, end, outputStart, outputEnd });
    start = end;
    outputStart = outputEnd;
  }
  if (start !== input.length || outputStart === 0) throw new Error('Invalid partition gzip packet length.');
  return { jobs, outputLength: outputStart };
}

export async function inflatePartitionMember(source, job, output) {
  let position = job.start;
  const input = new ReadableStream({
    pull(controller) {
      if (position === job.end) {
        controller.close();
        return;
      }
      const next = Math.min(position + 8 * 1024, job.end);
      controller.enqueue(source.slice(position, next));
      position = next;
    },
  });
  const reader = input.pipeThrough(new DecompressionStream('gzip')).getReader();
  let offset = job.outputStart;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > job.outputEnd - offset) {
        await reader.cancel();
        throw new Error('Partition gzip member exceeds its declared length.');
      }
      output.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== job.outputEnd) throw new Error('Partition gzip member length differs.');
}

export function createPartitionInflater(capacity) {
  const workers = [];
  // Only the shared buffers survive an import. A MemoryView is valid for one synchronous call.
  let packed, unpacked, reply;
  function reserve(bytes, length) {
    return bytes?.length >= length ? bytes : new Uint8Array(new SharedArrayBuffer(length));
  }
  function close() {
    for (const worker of workers) worker.terminate();
    workers.length = 0;
    packed = unpacked = reply = undefined;
  }
  const starting = [];
  try {
    for (let index = 0; index < capacity; index++) {
      const worker = new Worker(new URL('./partition-inflate-worker.js', import.meta.url), { type: 'module' });
      workers.push(worker);
      starting.push(new Promise(resolve => {
        worker.onmessage = ({ data }) => resolve(data?.ready === true);
        worker.onerror = () => resolve(false);
      }));
      worker.postMessage('ready-check');
    }
  } catch (error) {
    close();
    throw error;
  }
  const ready = new Promise(resolve => {
    const timeout = setTimeout(() => resolve(false), 2000);
    Promise.all(starting).then(results => {
      clearTimeout(timeout);
      resolve(results.every(Boolean));
    });
  }).then(available => {
    if (!available) close();
    return available;
  });

  function inflate(input) {
    if (workers.length === 0) return 0;
    try {
      if (reply || !Number.isInteger(input.length) || input.length < 4 || input.length > inflateBudget)
        throw new Error('Invalid partition gzip packet.');
      packed = reserve(packed, input.length);
      const source = packed.subarray(0, input.length);
      input.copyTo(source);
      const { jobs, outputLength } = planPartitionInflation(source);
      unpacked = reserve(unpacked, outputLength);
      const output = unpacked.subarray(0, outputLength);
      const active = Math.min(workers.length, jobs.length);
      // The worker owning the reader can wait without blocking the page's main thread.
      const state = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
      Atomics.store(state, 1, active);
      const started = performance.now();
      const deadline = started + 20_000;
      for (let index = 0; index < active; index++) workers[index].postMessage({ source, jobs, output, state });
      let pending = Atomics.load(state, 1);
      while (pending > 0 && Atomics.load(state, 2) === 0) {
        if (Atomics.wait(state, 1, pending, Math.max(0, deadline - performance.now())) === 'timed-out')
          throw new Error('Partition inflation timed out.');
        pending = Atomics.load(state, 1);
      }
      // Workers release their slots after the last output write. Never reuse a failed batch's storage.
      if (pending || Atomics.load(state, 2)) throw new Error('A partition member could not be inflated.');
      reply = output;
      console.debug('IOExtend paged inflate', jobs.length, input.length, outputLength, Math.round(performance.now() - started));
      return outputLength;
    } catch (error) {
      console.warn('IOExtend paged inflate fallback', error);
      close();
      return 0;
    }
  }

  function copyReply(output) {
    if (!reply || reply.length !== output.length) {
      close();
      return false;
    }
    try {
      output.set(reply);
      reply = undefined;
      return true;
    } catch (error) {
      console.warn('IOExtend paged inflate fallback', error);
      close();
      return false;
    }
  }
  return { ready, inflate, copyReply, close };
}
