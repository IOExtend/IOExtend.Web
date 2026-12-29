import { closeFile, failedAt, sealedAt, truncateFile, writtenAt } from './scratch-writer.js';

self.onmessage = async ({ data: { fileHandle, control, starts, lengths, bytes, slotBytes } }) => {
  let file;
  try {
    file = await fileHandle.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
  } catch {
    self.postMessage(false);
    return;
  }
  self.postMessage(true);
  for (let number = 0; ; number++) {
    while (Atomics.load(control, sealedAt) === number) Atomics.wait(control, sealedAt, number);
    const slot = number % starts.length;
    const length = lengths[slot];
    try {
      if (length === closeFile) file.close();
      // After an error the rest is only counted, so the reader never waits for it.
      else if (Atomics.load(control, failedAt) === 0) {
        if (length === truncateFile) file.truncate(starts[slot]);
        else for (let done = 0; done < length;) {
          const from = slot * slotBytes + done;
          const written = file.write(bytes.subarray(from, from + length - done), { at: starts[slot] + done });
          if (written <= 0) throw new Error('No bytes were written.');
          done += written;
        }
      }
    } catch (error) {
      const quota = error.name === 'QuotaExceededError' || /no space available/i.test(error.message);
      Atomics.store(control, failedAt, quota ? 2 : 1);
    }
    Atomics.store(control, writtenAt, number + 1);
    Atomics.notify(control, writtenAt);
    if (length === closeFile) return;
  }
};
