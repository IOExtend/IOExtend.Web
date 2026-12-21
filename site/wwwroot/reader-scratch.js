const growth = 4 * 1024 * 1024;

export function bufferScratchFile(file, budget, { batchWrites = false } = {}) {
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
  let batch;
  let start = 0;
  let used = 0;

  function resize(length) {
    const delta = length - buffer.byteLength;
    buffer.resize(length);
    budget.available -= delta;
  }

  function writeAll(bytes, at) {
    for (let i = 0; i < bytes.length;) {
      const written = file.write(bytes.subarray(i), { at: at + i });
      if (written <= 0) throw new Error('view.scratchFailed');
      i += written;
    }
  }

  function flushBatch() {
    if (!used) return;
    writeAll(batch.subarray(0, used), start);
    used = 0;
  }

  function spill() {
    const capacity = buffer.byteLength;
    // OPFS writes require a view backed by a fixed-length buffer.
    const bytes = new Uint8Array(buffer.transferToFixedLength(size));
    buffer = undefined;
    budget.available += capacity;
    writeAll(bytes, 0);
    file.reuseSpill?.(bytes, budget);
  }

  function spillForWrite() {
    spill();
    // Reuse part of the released budget for consecutive partition and cluster writes.
    const limit = 1024 * 1024;
    if (batchWrites && budget.available >= limit) {
      try {
        batch = new Uint8Array(limit);
        budget.available -= limit;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
  }

  return {
    read(destination, { at }) {
      if (!buffer) {
        flushBatch();
        return file.read(destination, { at });
      }
      const count = Math.min(destination.byteLength, Math.max(0, size - at));
      if (count) destination.set(new Uint8Array(buffer, at, count));
      return count;
    },
    write(source, { at }) {
      const end = at + source.byteLength;
      if (buffer && end > buffer.byteLength) {
        const limit = Math.min(buffer.maxByteLength, buffer.byteLength + budget.available);
        if (end > limit) spillForWrite();
        else {
          try {
            resize(Math.min(limit, Math.ceil(end / growth) * growth));
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            spillForWrite();
          }
        }
      }
      if (batch) {
        if (at !== start + used || used + source.length > batch.length) flushBatch();
        if (source.length >= batch.length) return file.write(source, { at });
        if (!used) start = at;
        batch.set(source, used);
        used += source.length;
        return source.length;
      }
      if (!buffer) return file.write(source, { at });
      new Uint8Array(buffer, at, source.byteLength).set(source);
      size = Math.max(size, end);
      return source.byteLength;
    },
    truncate(length) {
      if (!buffer || length !== 0) {
        if (buffer) spill();
        else if (length !== 0) flushBatch();
        file.truncate(length);
        used = 0;
        return;
      }
      resize(0);
      size = 0;
    },
    commit() {
      if (buffer) spill();
      else flushBatch();
    },
    close() {
      if (batch) {
        budget.available += batch.length;
        batch = undefined;
        used = 0;
      }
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

export function cacheSceneScratch(file, pageLimit = 128, { discardOnClose = false } = {}) {
  const pages = new Map();
  let length = 0;
  let storedLength = 0;
  let spill;
  let spare;
  // Keep eviction constant-time even when a spill supplies thousands of pages.
  const recent = {};
  recent.next = recent.prev = recent;

  function touch(page) {
    page.prev = recent.prev;
    page.next = recent;
    recent.prev.next = page;
    recent.prev = page;
    return page;
  }

  function unlink(page) {
    page.prev.next = page.next;
    page.next.prev = page.prev;
  }

  function clearPages() {
    pages.clear();
    spare = undefined;
    recent.next = recent.prev = recent;
    if (spill) {
      spill.budget.available += spill.size;
      spill = undefined;
    }
  }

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
    if (recent.prev.start === start) return recent.prev;
    let page = pages.get(start);
    if (page) {
      unlink(page);
    } else {
      if (pages.size === (spill?.limit ?? pageLimit)) {
        page = recent.next;
        flushPage(page);
        unlink(page);
        pages.delete(page.start);
      } else {
        page = spare ?? { bytes: new Uint8Array(pageBytes), dirtyStart: pageBytes, dirtyEnd: 0 };
      }
      page.start = start;
      if (preserve) {
        // Keep the slot if a partial read fails. Other pages may still share its buffer.
        spare = page;
        const { bytes } = page;
        const existing = Math.min(pageBytes, Math.max(0, storedLength - start));
        for (let copied = 0; copied < existing;) {
          const read = file.read(bytes.subarray(copied, existing), { at: start + copied });
          if (read <= 0) throw new Error('view.scratchFailed');
          copied += read;
        }
        bytes.fill(0, existing);
      }
      spare = undefined;
      pages.set(start, page);
    }
    return touch(page);
  }

  return {
    // Only bufferScratchFile transfers ownership of a spill. Regular writes
    // borrow the caller's bytes, which may be overwritten immediately.
    reuseSpill(bytes, budget) {
      const limit = Math.floor(bytes.byteLength / pageBytes);
      if (limit <= pageLimit || pages.size || bytes.byteLength > budget.available) return;
      spill = { limit, size: bytes.byteLength, budget };
      budget.available -= bytes.byteLength;
      for (let start = 0; start < limit * pageBytes; start += pageBytes) {
        const view = bytes.subarray(start, start + pageBytes);
        pages.set(start, touch({ start, bytes: view, dirtyStart: pageBytes, dirtyEnd: 0 }));
      }
    },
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
      // Write a large initial spill before splitting it into reusable pages.
      if (at === 0 && !length && !storedLength && !pages.size && count >= pageLimit * pageBytes &&
          !bytes.buffer.resizable && !bytes.buffer.growable) {
        while (length < count) {
          const written = file.write(bytes.subarray(length), { at: length });
          if (written <= 0) throw new Error('view.scratchFailed');
          length += written;
          storedLength = length;
        }
        return count;
      }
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
      clearPages();
      length = storedLength = size;
    },
    commit() { flushPages(); },
    flush() {
      flushPages();
      file.flush?.();
    },
    close() {
      try {
        if (!discardOnClose) flushPages();
      }
      finally {
        clearPages();
        file.close();
      }
    },
  };
}
