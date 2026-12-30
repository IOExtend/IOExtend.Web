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
    file.reuseSpill?.(bytes, budget);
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
            // Each growth walks the whole buffer again, so steps of a fixed size cost seconds in a buffer of gigabytes.
            resize(Math.min(limit, Math.ceil((end + end / 16) / growth) * growth));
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

// Keeps an empty file in memory, in blocks that another worker can take. Past the limit, or when there is no memory for
// one more block, the bytes go to the file.
export function memoryScratchFile(file, limit, blockBytes = 64 * 1024 * 1024) {
  let blocks = [];
  let size = 0;

  // Calls back with each part of a range that lies in one block.
  function split(at, count, part) {
    for (let done = 0; done < count;) {
      const inside = (at + done) % blockBytes;
      const length = Math.min(count - done, blockBytes - inside);
      part(new Uint8Array(blocks[Math.floor((at + done) / blockBytes)], inside, length), done);
      done += length;
    }
  }

  function commit() {
    if (!blocks) return;
    // Past a buffer in front of the file, which would hold the bytes in memory again and drop them on close.
    file.commit?.();
    split(0, size, (bytes, at) => {
      for (let done = 0; done < bytes.length;) {
        const written = file.write(bytes.subarray(done), { at: at + done });
        if (written <= 0) throw new Error('view.scratchFailed');
        done += written;
      }
    });
    blocks = undefined;
  }

  return {
    read(destination, { at }) {
      if (!blocks) return file.read(destination, { at });
      const count = Math.min(destination.byteLength, Math.max(0, size - at));
      split(at, count, (bytes, done) => destination.set(bytes, done));
      return count;
    },
    write(source, { at }) {
      const end = at + source.byteLength;
      if (blocks && end > limit) commit();
      try {
        while (blocks && blocks.length * blockBytes < end) blocks.push(new ArrayBuffer(blockBytes));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        commit();
      }
      if (!blocks) return file.write(source, { at });
      split(at, source.byteLength, (bytes, done) => bytes.set(source.subarray(done, done + bytes.length)));
      size = Math.max(size, end);
      return source.byteLength;
    },
    commit,
    // Gives the bytes away without writing them to the file. Undefined when the file already holds them.
    take() {
      if (!blocks) return undefined;
      const taken = { blocks, blockBytes, size };
      blocks = undefined;
      return taken;
    },
    close() {
      blocks = undefined;
      file.close();
    },
  };
}

// Cache archive pages after the shared in-memory scratch budget is exhausted.
const pageBytes = 64 * 1024;

export function cacheSceneScratch(file, pageLimit = 128) {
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
      try { flushPages(); }
      finally {
        clearPages();
        file.close();
      }
    },
  };
}
