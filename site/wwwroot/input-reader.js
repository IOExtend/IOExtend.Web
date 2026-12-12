const pageBytes = 64 * 1024;
const cacheBytes = 16 * 1024 * 1024;

// Compound streams can alternate between distant sectors. Keep random reads small,
// then double the window on consecutive misses up to the sequential read limit.
export function createInputReader(file, reader, largeWindow, onRead) {
  const limit = largeWindow ? 4 * 1024 * 1024 : pageBytes;
  const pages = new Map();
  const recent = new Set();
  let cached = 0;
  let last;
  let next = 0;
  let windowBytes = limit;

  function load(start) {
    const size = start === next ? Math.min(limit, windowBytes * 2) : pageBytes;
    let end = Math.min(start + size, file.size);
    // Stop before an existing window. Every page belongs to exactly one buffer.
    for (let at = start + pageBytes; at < end; at += pageBytes) {
      if (pages.has(at)) {
        end = at;
        break;
      }
    }
    while (cached + end - start > cacheBytes) {
      const oldest = recent.values().next().value;
      recent.delete(oldest);
      for (let at = oldest.start; at < oldest.end; at += pageBytes) pages.delete(at);
      cached -= oldest.bytes.length;
    }
    const bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
    if (bytes.length !== end - start) return null;
    const block = { start, end, bytes };
    for (let at = start; at < end; at += pageBytes) pages.set(at, block);
    cached += bytes.length;
    next = end;
    windowBytes = bytes.length;
    onRead?.(bytes.length);
    return block;
  }

  return function read(position, buffer, offset, count) {
    if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(count) ||
        count < 0 || count > file.size - position) return false;
    while (count > 0) {
      if (!last || position < last.start || position >= last.end) {
        const start = position - position % pageBytes;
        last = pages.get(start) ?? load(start);
        if (!last) return false;
        recent.delete(last);
        recent.add(last);
      }
      const inside = position - last.start;
      const take = Math.min(count, last.end - position);
      buffer.set(last.bytes.subarray(inside, inside + take), offset);
      position += take;
      offset += take;
      count -= take;
    }
    return true;
  };
}
