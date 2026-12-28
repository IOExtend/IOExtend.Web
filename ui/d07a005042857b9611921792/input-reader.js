const regularCache = 16 * 1024 * 1024;
const regularPage = 64 * 1024;

// Compound streams can alternate between distant sectors. Keep random reads small,
// then double the window on consecutive misses up to the sequential read limit.
export function createInputReader(file, reader, largeWindow, onRead, containerBudget = 0, readAhead = null) {
  // The viewer keeps more of the file until its streams are unpacked: they can lie scattered over the whole file, and
  // the unpacking follows right after a walk over all of it.
  let cacheBytes = largeWindow && file.size > regularCache ? Math.max(regularCache, containerBudget) : regularCache;
  let pageBytes = cacheBytes > regularCache ? 512 * 1024 : regularPage;
  const limit = largeWindow ? 4 * 1024 * 1024 : regularPage;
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
    const ready = readAhead?.take(start, end);
    if (ready) end = start + ready.length;
    while (cached + end - start > cacheBytes) {
      const oldest = recent.values().next().value;
      recent.delete(oldest);
      for (let at = oldest.start; at < oldest.end; at += pageBytes) pages.delete(at);
      cached -= oldest.bytes.length;
    }
    const bytes = ready ?? new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
    if (bytes.length !== end - start) return null;
    const block = { start, end, bytes };
    for (let at = start; at < end; at += pageBytes) pages.set(at, block);
    cached += bytes.length;
    next = end;
    windowBytes = bytes.length;
    if (ready || windowBytes === limit) readAhead?.schedule(end);
    onRead?.(bytes.length);
    return block;
  }

  function read(position, buffer, offset, count) {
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
  }

  read.finishContainer = () => {
    if (cacheBytes === regularCache) return;
    pages.clear();
    recent.clear();
    last = undefined;
    cached = 0;
    next = 0;
    windowBytes = limit;
    cacheBytes = regularCache;
    pageBytes = regularPage;
  };
  return read;
}
