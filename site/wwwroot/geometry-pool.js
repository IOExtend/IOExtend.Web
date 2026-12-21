const nameInputLimit = 1024 * 1024;
const inputLimit = 8 * 1024 * 1024;
const outputLimit = 16 * 1024 * 1024 + 16;
const timeout = 30_000;
const starting = 4;

export async function createGeometryPool(capacity, binary, useReaderRuntime = false, deferred = false) {
  const decoder = new URL(useReaderRuntime ? './geometry-reader-decoder.js' : './geometry-decoder.js', import.meta.url);
  const slots = [];
  let stopped = false;
  let submitted = 0;
  let directInputBytes = 0;
  let completed = 0;
  let bufferedReplies = 0;
  let bufferedBytes = 0;
  let failures = 0;
  let waitMs = 0;
  let startupWaitMs = 0;
  let workerWasmBytes = [];
  let nextTicket = 0;
  let maxWaiting = 0;
  const jobs = new Map();
  const waiting = [];

  function stop() {
    if (stopped) return;
    stopped = true;
    workerWasmBytes = slots.map(({ state }) => Atomics.load(state, 2) >>> 0);
    for (const { worker } of slots) worker.terminate();
    slots.length = 0;
    jobs.clear();
    waiting.length = 0;
  }

  try {
    for (let index = 0; index < capacity; index++) {
      const slot = {
        state: new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)),
        input: new Uint8Array(new SharedArrayBuffer(inputLimit)),
        output: new Uint8Array(new SharedArrayBuffer(outputLimit)),
      };
      if (deferred) Atomics.store(slot.state, 0, starting);
      const worker = new Worker(decoder, { type: 'module' });
      const ready = new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (deferred ? data.prepared : data.ready) resolve();
          else reject(new Error(data.error));
        };
        worker.onerror = () => {
          Atomics.store(slot.state, 0, -1);
          Atomics.notify(slot.state, 0);
          reject(new Error('Could not start the Revit geometry worker.'));
        };
      });
      slots.push({ ...slot, worker, ready });
      worker.postMessage({ slot, binary, deferred });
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

  let pending = deferred;
  function warmup() {
    if (stopped || !pending) return;
    pending = false;
    try {
      for (const { worker } of slots) worker.postMessage({ initialize: true });
    } catch (error) {
      console.warn('Could not start the Revit geometry worker pool.', error);
      fail();
    }
  }

  function fail() {
    failures++;
    stop();
  }

  function configure(message) {
    warmup();
    if (stopped) return false;
    try {
      // WASM can reach its first queue before the reader's event loop resumes.
      // All decoders share a single deadline for the remainder of startup.
      const deadline = performance.now() + timeout;
      for (const { state, worker } of slots) {
        if (Atomics.load(state, 0) === starting) {
          const before = performance.now();
          Atomics.wait(state, 0, starting, Math.max(0, deadline - before));
          startupWaitMs += performance.now() - before;
        }
        if (Atomics.load(state, 0) !== 0) {
          fail();
          return false;
        }
        Atomics.store(state, 0, 3);
        worker.postMessage(message);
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
  }

  // Replies are taken out of the worker slots as soon as they are complete, and packets that find no free slot wait in
  // the pool, so a slow reply at the head of the consumer's queue does not keep the other workers idle. Tickets are
  // numbers of jobs, not of slots. The pool advances whenever the consumer calls into it.
  function freeSlot() {
    return slots.find(slot => !slot.job && Atomics.load(slot.state, 0) === 0);
  }

  function start(slot, job, bytes) {
    const direct = typeof bytes.copyTo === 'function';
    const size = bytes.length;
    try {
      if (direct) bytes.copyTo(slot.input);
      else slot.input.set(bytes);
      Atomics.store(slot.state, 1, size);
      slot.job = job;
      job.slot = slot;
      Atomics.store(slot.state, 0, 1);
      slot.worker.postMessage({ decode: true, scanNames: job.scanNames });
    } catch {
      fail();
      return false;
    }
    if (direct) directInputBytes += size;
    return true;
  }

  function reap() {
    for (const slot of slots) {
      const job = slot.job;
      if (!job) continue;
      const state = Atomics.load(slot.state, 0);
      if (state === 2) {
        const size = Atomics.load(slot.state, 1);
        if (size > slot.output.length) {
          fail();
          return;
        }
        job.reply = slot.output.slice(0, size);
        slot.job = undefined;
        Atomics.store(slot.state, 0, 0);
      } else if (state !== 1) {
        fail();
        return;
      }
    }
  }

  function dispatch() {
    while (waiting.length) {
      const slot = freeSlot();
      if (!slot) return;
      const job = waiting.shift();
      if (!start(slot, job, job.bytes)) return;
      job.bytes = undefined;
    }
  }

  function waitFor(job) {
    const started = performance.now();
    for (;;) {
      reap();
      if (stopped) break;
      dispatch();
      if (stopped || job.reply) break;
      const slot = job.slot && !job.reply ? job.slot : slots.find(item => item.job);
      if (!slot || performance.now() - started > timeout) {
        fail();
        break;
      }
      Atomics.wait(slot.state, 0, 1, 2);
    }
    waitMs += performance.now() - started;
    return !stopped && job.reply !== undefined;
  }

  function copyOf(bytes) {
    if (typeof bytes.copyTo !== 'function') return bytes.slice();
    const copy = new Uint8Array(bytes.length);
    bytes.copyTo(copy);
    return copy;
  }

  return {
    warmup,
    configure: (schema, includeDetailLevels) => configure({ schema, includeDetailLevels }),
    configureNames: (nameIds, namesAndCaptionsOnly) => configure({ nameIds, namesAndCaptionsOnly }),
    submit(bytes, scanNames = false) {
      if (scanNames && bytes.length > nameInputLimit) return -1;
      if (stopped || pending) return -1;
      if (bytes.length > inputLimit) {
        fail();
        return -1;
      }
      reap();
      if (!stopped) dispatch();
      if (stopped) return -1;
      const job = { ticket: nextTicket++, scanNames };
      const slot = waiting.length === 0 ? freeSlot() : undefined;
      if (slot) {
        if (!start(slot, job, bytes)) return -1;
      } else {
        job.bytes = copyOf(bytes);
        waiting.push(job);
        maxWaiting = Math.max(maxWaiting, waiting.length);
      }
      jobs.set(job.ticket, job);
      submitted++;
      return job.ticket;
    },
    collect(ticket, minimum = 16) {
      const job = jobs.get(ticket);
      if (stopped || !job) {
        if (!stopped) fail();
        return new Uint8Array(0);
      }
      if (!waitFor(job) || job.reply.length < minimum) {
        if (!stopped) fail();
        return new Uint8Array(0);
      }
      jobs.delete(ticket);
      completed++;
      return job.reply;
    },
    pending(ticket) {
      const job = jobs.get(ticket);
      if (stopped || !job || job.reply) return false;
      // Keep the other slots busy while the coordinator works on a record chunk.
      // Collection still owns the reply and handles any worker failure.
      reap();
      if (!stopped) dispatch();
      return !stopped && !job.reply;
    },
    replyLength(ticket) {
      const job = jobs.get(ticket);
      if (stopped || !job) {
        if (!stopped) fail();
        return 0;
      }
      if (!waitFor(job) || job.reply.length < 16) {
        if (!stopped) fail();
        return 0;
      }
      return job.reply.length;
    },
    copyReply(ticket, destination) {
      if (stopped) return false;
      const job = jobs.get(ticket);
      if (!job?.reply || job.reply.length !== destination.length || job.reply.length < 16) {
        fail();
        return false;
      }
      destination.set(job.reply);
      jobs.delete(ticket);
      completed++;
      bufferedReplies++;
      bufferedBytes += job.reply.length;
      return true;
    },
    stats() {
      const workerBytes = stopped ? workerWasmBytes : slots.map(({ state }) => Atomics.load(state, 2) >>> 0);
      return { capacity, submitted, directInputBytes, completed, failures, waitMs, startupWaitMs, bufferedReplies, bufferedBytes, maxWaiting, workerWasmBytes: workerBytes };
    },
    stop,
  };
}
export function createGeometryBridge(builder, capacity, useReaderRuntime = false) {
  let binary;
  let pool;
  let heapBytes;
  let heapView;
  let geometryReported = false;
  let nameStart;
  builder.withResourceLoader((type, name, url, integrity) => {
    if (type !== 'dotnetwasm') return null;
    const response = fetch(url, { integrity });
    binary = response.then(result => result.clone().blob()).catch(() => null);
    return response;
  });

  function reportGeometry(active, mainWasmBytesAtStop) {
    if (geometryReported) return;
    geometryReported = true;
    console.debug('IOExtend geometry pool ' + JSON.stringify({ ...active.stats(), mainWasmBytesAtStop }));
  }

  function close() {
    const active = pool;
    if (!active) return;
    pool = undefined;
    active.stop();
    const mainWasmBytesAtStop = heapBytes?.();
    reportGeometry(active, mainWasmBytesAtStop);
    if (nameStart) {
      const stats = active.stats();
      for (const field of ['submitted', 'directInputBytes', 'completed', 'failures', 'waitMs', 'startupWaitMs', 'bufferedReplies', 'bufferedBytes']) stats[field] -= nameStart[field];
      console.debug('IOExtend name pool ' + JSON.stringify({ ...stats, mainWasmBytesAtStop }));
    }
  }

  return {
    imports: {
      geometryConfigure: (schema, includeDetailLevels) => pool?.configure(schema, includeDetailLevels) ?? false,
      geometrySubmit: bytes => pool?.submit(bytes) ?? -1,
      geometryCollect: ticket => pool?.collect(ticket) ?? new Uint8Array(0),
      geometryPending: ticket => pool?.pending(ticket) ?? false,
      geometryReplyLength: ticket => pool?.replyLength(ticket) ?? 0,
      geometryCopyReply: (ticket, destination) => pool?.copyReply(ticket, destination) ?? false,
      geometryStop() {
        if (!heapView) close();
        else if (pool) reportGeometry(pool, heapBytes?.());
      },
      nameConfigure(ids, namesAndCaptionsOnly) {
        if (!pool || !heapView) return false;
        reportGeometry(pool, heapBytes?.());
        nameStart = pool.stats();
        return pool.configureNames(ids, namesAndCaptionsOnly);
      },
      nameSubmit(address, length) {
        if (!pool || !heapView) return -1;
        const start = address >>> 0;
        const bytes = heapView().subarray(start, start + length);
        return bytes.length === length ? pool.submit(bytes, true) : -1;
      },
      nameCollect: ticket => pool?.collect(ticket, 4) ?? new Uint8Array(0),
      nameStop: close,
    },
    warmup() { pool?.warmup(); },
    async start(coordinator, getHeapBytes, getHeapView, { deferUntilPartitions = false } = {}) {
      if (typeof coordinator.EnableSourceGeometryQueue !== 'function') return;
      heapBytes = getHeapBytes;
      try {
        pool = await createGeometryPool(capacity, await binary, useReaderRuntime, deferUntilPartitions);
        coordinator.EnableSourceGeometryQueue(capacity);
        if (getHeapView && typeof coordinator.EnableSourceNameQueue === 'function') {
          coordinator.EnableSourceNameQueue(capacity);
          heapView = getHeapView;
        }
      } catch (error) {
        close();
        console.warn('Could not start the Revit geometry worker pool.', error);
      }
    },
    close,
  };
}
