const windowBytes = 4 * 1024 * 1024;

// Workers read the next windows of a file into shared memory while the reader, which blocks its own thread, uses the
// current one. A window that is not there or failed is left to the caller, who reads the file itself.
export function createReadAhead(file, workerCount, slotCount = 2 * workerCount) {
  const workers = [];
  const state = new Int32Array(new SharedArrayBuffer(slotCount * Int32Array.BYTES_PER_ELEMENT));
  const slots = Array.from({ length: slotCount }, (_, index) =>
    ({ index, start: 0, end: 0, bytes: new Uint8Array(new SharedArrayBuffer(windowBytes)) }));
  let turn = 0;

  function close() {
    for (const worker of workers) worker.terminate();
    workers.length = slots.length = 0;
  }

  const starting = [];
  try {
    for (let index = 0; index < workerCount; index++) {
      const worker = new Worker(new URL('./read-ahead-worker.js', import.meta.url), { type: 'module' });
      workers.push(worker);
      starting.push(new Promise(resolve => {
        worker.onmessage = () => resolve(true);
        worker.onerror = () => resolve(false);
      }));
      worker.postMessage({ file, state });
    }
  } catch (error) {
    close();
    throw error;
  }
  // A worker that is not running yet cannot start while its owner waits for it.
  const ready = Promise.race([Promise.all(starting), new Promise(resolve => setTimeout(() => resolve([false]), 2000))])
    .then(started => {
      if (!started.every(Boolean)) close();
      return workers.length > 0;
    });

  const holding = position => slots.find(slot => slot.start <= position && position < slot.end);

  // Returns the bytes from start up to end or to the end of the window that holds start.
  function take(start, end) {
    const slot = holding(start);
    if (!slot) return null;
    if (Atomics.load(state, slot.index) === 0 && Atomics.wait(state, slot.index, 0, 20_000) === 'timed-out') {
      close();
      return null;
    }
    if (Atomics.load(state, slot.index) !== 1) {
      close();
      return null;
    }
    return slot.bytes.slice(start - slot.start, Math.min(end, slot.end) - slot.start);
  }

  function schedule(position) {
    const horizon = position + slots.length * windowBytes;
    for (let start = position; start < file.size && start < horizon;) {
      const held = holding(start);
      if (held) {
        start = held.end;
        continue;
      }
      const slot = slots.find(({ index, start: from, end }) =>
        (end === 0 || Atomics.load(state, index) !== 0) && (end <= position || from >= horizon));
      if (!slot) return;
      slot.start = start;
      slot.end = Math.min(start + windowBytes, file.size);
      Atomics.store(state, slot.index, 0);
      workers[turn++ % workers.length].postMessage({ index: slot.index, start, end: slot.end, bytes: slot.bytes });
      start = slot.end;
    }
  }

  return { ready, take, schedule, close };
}
