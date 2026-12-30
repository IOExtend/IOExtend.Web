export function scratchUnavailable(error) {
  return ['SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(error.name);
}

async function removeScratch(name) {
  try {
    const directory = await navigator.storage.getDirectory();
    for (;;) {
      try {
        await directory.removeEntry(name, { recursive: true });
        return;
      } catch (error) {
        if (error.name === 'NotFoundError') return;
        // Terminating the worker and releasing its sync file handle are asynchronous.
        if (error.name !== 'NoModificationAllowedError') throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  } catch (error) {
    console.warn('Не удалось удалить временные данные модели.', error);
  }
}

function holdScratchLease(name) {
  if (!navigator.locks) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    navigator.locks.request(name, () => new Promise(release => resolve(release))).catch(reject);
  });
}

export async function createScratch(prefix, signal) {
  if (!globalThis.crypto?.randomUUID || !navigator.storage?.getDirectory) return;
  const scratch = { name: `${prefix}-${crypto.randomUUID()}.tmp` };
  try {
    scratch.release = await holdScratchLease(scratch.name);
    const directory = await navigator.storage.getDirectory();
    signal.throwIfAborted();
    scratch.directory = await directory.getDirectoryHandle(scratch.name, { create: true });
    signal.throwIfAborted();
    return scratch;
  } catch (error) {
    await disposeScratch(scratch);
    if (!scratchUnavailable(error)) throw error;
  }
}

export async function disposeScratch(scratch) {
  if (!scratch) return;
  scratch.reader?.terminate();
  try { if (scratch.directory) await removeScratch(scratch.name); }
  finally { scratch.release?.(); }
}

export async function cleanAbandonedScratch() {
  if (!navigator.locks || !navigator.storage?.getDirectory) return;
  try {
    const directory = await navigator.storage.getDirectory();
    for await (const name of directory.keys()) {
      if (!/^(?:ioviewer-open|ioextend-operation)-[a-f0-9-]{36}\.tmp$/.test(name)) continue;
      await navigator.locks.request(name, { ifAvailable: true }, lease => lease && removeScratch(name));
    }
  } catch (error) {
    if (!scratchUnavailable(error)) console.warn('Не удалось очистить временные данные модели.', error);
  }
}
