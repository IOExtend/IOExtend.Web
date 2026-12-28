import { cacheSceneScratch } from './reader-scratch.js';
import { scratchUnavailable } from './scratch-directory.js';

const resultPageSize = 256 * 1024;
const resultPageCount = 4;

export function revitTemporaryPrefix(output) {
  return '/result/.' + output.split('/').at(-1) + '.';
}

function bufferResult(handle) {
  const pages = new Map();
  let size = 0;
  let storedSize = 0;

  function writePage(offset, page) {
    for (let written = page.first; written < page.end;) {
      const count = handle.write(page.bytes.subarray(written, page.end), { at: offset + written });
      if (count <= 0) throw new Error('Could not write the operation result.');
      written += count;
      storedSize = Math.max(storedSize, offset + written);
    }
    page.first = resultPageSize;
    page.end = 0;
  }

  function pageAt(start) {
    const cached = pages.get(start);
    if (cached) {
      pages.delete(start);
      pages.set(start, cached);
      return cached;
    }

    let bytes;
    if (pages.size === resultPageCount) {
      const [oldest, page] = pages.entries().next().value;
      writePage(oldest, page);
      pages.delete(oldest);
      bytes = page.bytes;
      bytes.fill(0);
    } else bytes = new Uint8Array(resultPageSize);

    const end = Math.min(resultPageSize, storedSize - start);
    for (let read = 0; read < end;) {
      const count = handle.read(bytes.subarray(read, end), { at: start + read });
      if (count <= 0) throw new Error('Could not read the operation result.');
      read += count;
    }
    const page = { bytes, first: resultPageSize, end: 0 };
    pages.set(start, page);
    return page;
  }

  function flush() {
    for (const [offset, page] of pages) writePage(offset, page);
    handle.flush();
  }

  return {
    read(target, { at }) {
      const count = Math.min(target.length, Math.max(0, size - at));
      for (let read = 0; read < count;) {
        const position = at + read;
        const offset = position % resultPageSize;
        const length = Math.min(count - read, resultPageSize - offset);
        target.set(pageAt(position - offset).bytes.subarray(offset, offset + length), read);
        read += length;
      }
      return count;
    },
    write(source, { at }) {
      for (let written = 0; written < source.length;) {
        const position = at + written;
        const offset = position % resultPageSize;
        const length = Math.min(source.length - written, resultPageSize - offset);
        const page = pageAt(position - offset);
        page.bytes.set(source.subarray(written, written + length), offset);
        page.first = Math.min(page.first, offset);
        page.end = Math.max(page.end, offset + length);
        written += length;
      }
      if (source.length) size = Math.max(size, at + source.length);
      return source.length;
    },
    truncate(length) {
      if (length !== 0) flush();
      handle.truncate(length);
      pages.clear();
      size = storedSize = length;
    },
    flush,
    close() {
      try { flush(); }
      finally {
        pages.clear();
        handle.close();
      }
    },
  };
}

function bufferScratchWrites(handle) {
  const bytes = new Uint8Array(resultPageSize);
  let start = 0;
  let length = 0;
  let storedSize = 0;

  function drain() {
    for (let written = 0; written < length;) {
      const count = handle.write(bytes.subarray(written, length), { at: start + written });
      if (count <= 0) throw new Error('Could not write operation scratch.');
      written += count;
      storedSize = Math.max(storedSize, start + written);
    }
    length = 0;
  }

  function flush() {
    drain();
    handle.flush();
  }

  return {
    read(destination, { at }) {
      const end = at + destination.length;
      if (length && at >= start && end <= start + length) {
        destination.set(bytes.subarray(at - start, end - start));
        return destination.length;
      }
      if (length && (end > storedSize || (at < start + length && end > start))) drain();
      return handle.read(destination, { at });
    },
    write(source, { at }) {
      if (length && (at < start || at > start + length || at + source.length > start + bytes.length)) drain();
      if (source.length > bytes.length) {
        const written = handle.write(source, { at });
        storedSize = Math.max(storedSize, at + written);
        return written;
      }
      if (!length) start = at;
      const offset = at - start;
      bytes.set(source, offset);
      length = Math.max(length, offset + source.length);
      return source.length;
    },
    truncate(size) {
      if (size !== 0) drain();
      handle.truncate(size);
      length = 0;
      storedSize = size;
    },
    flush,
    close() {
      try { drain(); }
      finally { handle.close(); }
    },
  };
}

export async function createResultStorage(fs, output, directory, slotsNeeded, scratchPaths = [], bufferResults = false,
  sceneInputSize = 0) {
  if (!directory || !globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle) return;

  const scenePageLimit = sceneInputSize >= 1024 ** 3 && globalThis.navigator?.deviceMemory >= 8 ? 512 : undefined;
  const slots = [];
  const mapped = new WeakMap();
  const outputs = Array.isArray(output) ? output : [output];
  const temporaryPrefixes = outputs.map(revitTemporaryPrefix);
  const { mknod, unlink } = fs;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    fs.mknod = mknod;
    fs.unlink = unlink;
    let firstError;
    for (const { handle, buffered } of slots) {
      try { (buffered ?? handle).close(); }
      catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  }

  try {
    for (let index = 0; index < slotsNeeded + scratchPaths.length; index++) {
      const file = await directory.getFileHandle(String(index), { create: true });
      slots.push({ file, handle: await file.createSyncAccessHandle(), used: false });
    }
  } catch (error) {
    close();
    if (scratchUnavailable(error)) return;
    throw error;
  }

  fs.mknod = function (path, mode, ...args) {
    const node = mknod.call(this, path, mode, ...args);
    // Revit names temporary files after the result. NwcIO uses an independent name.
    const isTemporary = path.endsWith('.tmp') &&
      (temporaryPrefixes.some(prefix => path.startsWith(prefix)) || /^\/result\/nwcio-[0-9a-f]{32}\.tmp$/.test(path));
    const isScratch = scratchPaths.includes(path);
    if (!fs.isFile(mode) || (!outputs.includes(path) && !isTemporary && !isScratch)) return node;
    const slot = slots.find(item => !item.used);
    if (!slot) return node;
    slot.used = true;
    mapped.set(node, slot);
    if (isScratch) slot.buffered = path === '/scratch/export'
      ? cacheSceneScratch(slot.handle, scenePageLimit)
      : bufferScratchWrites(slot.handle);
    else if (bufferResults) slot.buffered = bufferResult(slot.handle);
    const handle = slot.buffered ?? slot.handle;
    const { setattr } = node.node_ops;
    node.node_ops = { ...node.node_ops, setattr(target, { size, ...attrs }) {
      if (size !== undefined) {
        handle.truncate(size);
        target.usedBytes = size;
      }
      setattr(target, attrs);
    } };
    node.stream_ops = {
      llseek: node.stream_ops.llseek,
      fsync() { handle.flush(); return 0; },
      read(stream, buffer, offset, length, position) {
        const count = Math.min(length, Math.max(0, node.usedBytes - position));
        return count ? handle.read(buffer.subarray(offset, offset + count), { at: position }) : 0;
      },
      write(stream, buffer, offset, length, position) {
        for (let written = 0; written < length;) {
          const count = handle.write(buffer.subarray(offset + written, offset + length), { at: position + written });
          if (count <= 0) throw new fs.ErrnoError(29);
          written += count;
        }
        node.usedBytes = Math.max(node.usedBytes, position + length);
        return length;
      },
    };
    return node;
  };

  fs.unlink = function (path) {
    const { object: node } = fs.analyzePath(path);
    const slot = node && mapped.get(node);
    unlink.call(this, path);
    if (!slot) return;
    (slot.buffered ?? slot.handle).truncate(0);
    slot.buffered = undefined;
    slot.used = false;
    mapped.delete(node);
  };

  return {
    close,
    async result(name, path = outputs[0]) {
      const node = fs.lookupPath(path).node;
      const slot = mapped.get(node);
      if (!slot) return;
      close();
      const file = await slot.file.getFile();
      if (file.size !== node.usedBytes) throw new Error('The saved file has an unexpected length.');
      return new File([file], name);
    },
  };
}
