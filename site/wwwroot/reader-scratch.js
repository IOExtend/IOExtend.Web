const growth = 4 * 1024 * 1024;

export function bufferScratchFile(file, budget) {
  if (!budget || typeof ArrayBuffer.prototype.resize !== 'function' ||
      typeof ArrayBuffer.prototype.transferToFixedLength !== 'function') return file;

  let buffer;
  try {
    buffer = new ArrayBuffer(0, { maxByteLength: budget.available });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return file;
  }
  let size = 0;

  function resize(length) {
    const delta = length - buffer.byteLength;
    buffer.resize(length);
    budget.available -= delta;
  }

  function commit() {
    if (!buffer) return;
    const capacity = buffer.byteLength;
    // OPFS writes require a view backed by a fixed-length buffer.
    const bytes = new Uint8Array(buffer.transferToFixedLength(size));
    buffer = undefined;
    budget.available += capacity;
    for (let at = 0; at < size;) {
      const written = file.write(bytes.subarray(at), { at });
      if (written <= 0) throw new Error('view.scratchFailed');
      at += written;
    }
  }

  return {
    read(destination, { at }) {
      if (!buffer) return file.read(destination, { at });
      const count = Math.min(destination.byteLength, Math.max(0, size - at));
      if (count) destination.set(new Uint8Array(buffer, at, count));
      return count;
    },
    write(source, { at }) {
      const end = at + source.byteLength;
      if (buffer && end > buffer.byteLength) {
        const limit = Math.min(buffer.maxByteLength, buffer.byteLength + budget.available);
        if (end > limit) commit();
        else {
          try {
            resize(Math.min(limit, Math.ceil(end / growth) * growth));
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            commit();
          }
        }
      }
      if (!buffer) return file.write(source, { at });
      new Uint8Array(buffer, at, source.byteLength).set(source);
      size = Math.max(size, end);
      return source.byteLength;
    },
    truncate(length) {
      if (!buffer || length !== 0) {
        commit();
        file.truncate(length);
        return;
      }
      resize(0);
      size = 0;
    },
    commit,
    close() {
      if (buffer) {
        budget.available += buffer.byteLength;
        buffer = undefined;
      }
      file.close();
    },
  };
}

// Cache archive pages after the shared in-memory scratch budget is exhausted.
const pageBytes = 64 * 1024;
const pageLimit = 128;

export function cacheSceneScratch(file) {
  const pages = new Map();
  let length = 0;
  let storedLength = 0;
  let lastPage;

  function flushPage(page) {
    if (page.dirtyEnd <= page.dirtyStart) return;
    for (let from = page.dirtyStart; from < page.dirtyEnd;) {
      const written = file.write(page.bytes.subarray(from, page.dirtyEnd), { at: page.start + from });
      if (written <= 0) throw new Error('view.scratchFailed');
      from += written;
      storedLength = Math.max(storedLength, page.start + from);
    }
    page.dirtyStart = pageBytes;
    page.dirtyEnd = 0;
  }

  function flushPages() {
    for (const page of pages.values()) flushPage(page);
  }

  function getPage(start, preserve) {
    if (lastPage?.start === start) return lastPage;
    let page = pages.get(start);
    if (page) {
      pages.delete(start);
    } else {
      let bytes;
      if (pages.size === pageLimit) {
        const oldest = pages.values().next().value;
        flushPage(oldest);
        pages.delete(oldest.start);
        bytes = oldest.bytes;
      } else {
        bytes = new Uint8Array(pageBytes);
      }
      if (preserve) {
        const existing = Math.min(pageBytes, Math.max(0, storedLength - start));
        for (let copied = 0; copied < existing;) {
          const read = file.read(bytes.subarray(copied, existing), { at: start + copied });
          if (read <= 0) throw new Error('view.scratchFailed');
          copied += read;
        }
        bytes.fill(0, existing);
      }
      page = { start, bytes, dirtyStart: pageBytes, dirtyEnd: 0 };
    }
    pages.set(start, page);
    return lastPage = page;
  }

  return {
    read(bytes, { at }) {
      const count = Math.min(bytes.byteLength, Math.max(0, length - at));
      for (let copied = 0; copied < count;) {
        const inside = at % pageBytes;
        const page = getPage(at - inside, true);
        const part = Math.min(count - copied, pageBytes - inside);
        bytes.set(page.bytes.subarray(inside, inside + part), copied);
        copied += part;
        at += part;
      }
      return count;
    },
    write(bytes, { at }) {
      const count = bytes.byteLength;
      for (let copied = 0; copied < count;) {
        const inside = at % pageBytes;
        const part = Math.min(count - copied, pageBytes - inside);
        const page = getPage(at - inside, part !== pageBytes);
        page.bytes.set(bytes.subarray(copied, copied + part), inside);
        page.dirtyStart = Math.min(page.dirtyStart, inside);
        page.dirtyEnd = Math.max(page.dirtyEnd, inside + part);
        copied += part;
        at += part;
      }
      if (count) length = Math.max(length, at);
      return count;
    },
    truncate(size) {
      if (size !== 0) flushPages();
      file.truncate(size);
      pages.clear();
      lastPage = undefined;
      length = storedLength = size;
    },
    commit() { flushPages(); },
    flush() {
      flushPages();
      file.flush?.();
    },
    close() {
      try { flushPages(); }
      finally { file.close(); }
    },
  };
}
