// What a slot asks of the worker instead of a write of that many bytes.
export const closeFile = -1;
export const truncateFile = -2;
// Places in the shared control words.
export const sealedAt = 0;
export const writtenAt = 1;
export const failedAt = 2;

const slotBytes = 256 * 1024;

// Writes to a storage file are several times slower than reads. A worker with a handle of its own does them, in the order
// they were made, while the reader goes on. The result works like the handle of the reader: a read sees every earlier
// write, from shared memory while the worker has not written it yet. An error of the worker comes with a later call.
// Without a second handle on the file, which some browsers do not give, or without the memory the result is a plain handle.
export async function writeBehind(fileHandle, slotCount) {
  let file, worker, control, starts, lengths, bytes;
  let started = false;
  try {
    file = await fileHandle.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
    control = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
    starts = new Float64Array(new SharedArrayBuffer(slotCount * Float64Array.BYTES_PER_ELEMENT));
    lengths = new Int32Array(new SharedArrayBuffer(slotCount * Int32Array.BYTES_PER_ELEMENT));
    bytes = new Uint8Array(new SharedArrayBuffer(slotCount * slotBytes));
    worker = new Worker(new URL('./scratch-writer-worker.js', import.meta.url), { type: 'module' });
    started = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = reject;
      worker.postMessage({ fileHandle, control, starts, lengths, bytes, slotBytes });
      setTimeout(resolve, 2000, false);
    });
  } catch (error) {
    console.debug('IOExtend scratch writer', error);
  }
  if (!started) {
    worker?.terminate();
    return file ?? fileHandle.createSyncAccessHandle();
  }

  // The slot with this number is being filled. Numbers go on past the slot count, and the place is their remainder.
  let open = 0;
  let filled = 0;
  // Where the file ends once every write is done.
  let size = 0;
  let closed = false;

  function check() {
    const failure = Atomics.load(control, failedAt);
    if (failure === 2) throw new DOMException('No space available: the storage quota is used up.', 'QuotaExceededError');
    if (failure) throw new Error('view.scratchFailed');
  }

  // Waits until the worker is done with every slot before this number.
  function wait(number) {
    for (;;) {
      const written = Atomics.load(control, writtenAt);
      if (written >= number) return;
      if (Atomics.wait(control, writtenAt, written, 60_000) === 'timed-out') throw new Error('view.scratchFailed');
    }
  }

  function seal(length) {
    lengths[open % slotCount] = length;
    filled = 0;
    Atomics.store(control, sealedAt, ++open);
    Atomics.notify(control, sealedAt);
  }

  function drain() {
    if (filled) seal(filled);
    wait(open);
    check();
  }

  function ask(operation, start) {
    if (filled) seal(filled);
    wait(open - slotCount + 1);
    starts[open % slotCount] = start;
    seal(operation);
  }

  return {
    read(destination, { at }) {
      const end = at + destination.byteLength;
      const written = Atomics.load(control, writtenAt);
      for (let number = filled ? open : open - 1; number >= written; number--) {
        const slot = number % slotCount;
        const length = number === open ? filled : lengths[slot];
        const start = starts[slot];
        if (length >= 0 && (start >= end || start + length <= at)) continue;
        if (length < 0 || start > at || start + length < end) {
          // Only a part of the range is here.
          if (number === open) seal(filled);
          wait(number + 1);
          break;
        }
        const from = slot * slotBytes + at - start;
        destination.set(bytes.subarray(from, from + destination.byteLength));
        return destination.byteLength;
      }
      check();
      // A handle may return less than asked for, so the file is read until it gives no more.
      let count = 0;
      while (count < destination.byteLength) {
        const got = file.read(destination.subarray(count), { at: at + count });
        if (!(got > 0)) break;
        count += got;
      }
      // Zeros up to a write further on that the file does not have yet.
      const held = Math.max(count, Math.min(size - at, destination.byteLength));
      destination.fill(0, count, held);
      return held;
    },
    write(source, { at }) {
      check();
      for (let done = 0; done < source.byteLength;) {
        if (filled && (filled === slotBytes || starts[open % slotCount] + filled !== at + done)) seal(filled);
        const slot = open % slotCount;
        if (!filled) {
          wait(open - slotCount + 1);
          starts[slot] = at + done;
        }
        const count = Math.min(source.byteLength - done, slotBytes - filled);
        bytes.set(source.subarray(done, done + count), slot * slotBytes + filled);
        filled += count;
        done += count;
      }
      size = Math.max(size, at + source.byteLength);
      return source.byteLength;
    },
    truncate(length) {
      check();
      ask(truncateFile, length);
      size = length;
    },
    flush() {
      drain();
      file.flush();
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        ask(closeFile, 0);
        wait(open);
        check();
      } finally {
        worker.terminate();
        file.close();
      }
    },
  };
}
